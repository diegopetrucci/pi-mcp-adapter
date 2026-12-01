import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAsyncAuthSecretStore, loadTestAsyncKeyringEntryClass, setTestAsyncKeyringEntryClass, setTestKeyringEntryClass } from "../mcp-auth.ts";
import { createAsyncSecureKeyringStore, loadTestAsyncSecureKeyringEntryClass, setTestAsyncSecureKeyringEntryClass } from "../secure-keyring.ts";
import { hasPendingKeyringJobs, runKeyringJob, runKeyringOperation } from "../keyring-queue.ts";

type Deferred = { resolve(v: string | null): void };

describe("async OS keyring access", () => {
  const events: string[] = [];
  const pending: Deferred[] = [];
  let syncCalls = 0;
  const original = process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE;

  class FakeAsyncEntry {
    constructor(readonly service: string, readonly account: string) {}
    getPassword(): Promise<string | null> {
      events.push(`start:${this.service}:${this.account}`);
      return new Promise(resolve => pending.push({ resolve }));
    }
    async setPassword(): Promise<void> {}
    async deleteCredential(): Promise<boolean> { return true; }
  }
  class FakeSyncEntry {
    getPassword(): string | null { syncCalls++; return null; }
    setPassword(): void { syncCalls++; }
    deleteCredential(): boolean { syncCalls++; return true; }
  }

  beforeEach(() => {
    delete process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
    events.length = 0; pending.length = 0; syncCalls = 0;
    setTestAsyncKeyringEntryClass(FakeAsyncEntry);
    setTestAsyncSecureKeyringEntryClass(FakeAsyncEntry);
    setTestKeyringEntryClass(FakeSyncEntry);
  });
  afterEach(() => {
    if (original === undefined) delete process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
    else process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = original;
    setTestAsyncKeyringEntryClass(undefined);
    setTestAsyncSecureKeyringEntryClass(undefined);
    setTestKeyringEntryClass(undefined);
    for (const p of pending) p.resolve(null);
  });

  it("keeps timers firing while a read is pending and never touches sync Entry", async () => {
    const read = getAsyncAuthSecretStore().read("a");
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    await new Promise(r => setTimeout(r, 40));
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(2);
    pending[0].resolve("secret");
    await expect(read).resolves.toBe("secret");
    const store = getAsyncAuthSecretStore();
    await store.write("a", "x");
    await store.remove("a");
    expect(syncCalls).toBe(0);
  });

  it("serializes operations across OAuth and bearer stores", async () => {
    const oauth = getAsyncAuthSecretStore().read("one");
    const bearer = createAsyncSecureKeyringStore("bearer-svc").read("two");
    await new Promise(r => setTimeout(r, 10));
    expect(events).toHaveLength(1);
    pending[0].resolve("1");
    await expect(oauth).resolves.toBe("1");
    await new Promise(r => setTimeout(r, 10));
    expect(events).toHaveLength(2);
    expect(events[1]).toBe("start:bearer-svc:two");
    pending[1].resolve("2");
    await expect(bearer).resolves.toBe("2");
  });

  it("abort rejects a queued op without starting it and the queue advances", async () => {
    const first = getAsyncAuthSecretStore().read("first");
    const controller = new AbortController();
    const queued = getAsyncAuthSecretStore().read("queued", controller.signal);
    const third = getAsyncAuthSecretStore().read("third");
    controller.abort(new Error("stop"));
    await expect(queued).rejects.toThrow("stop");
    pending[0].resolve("f");
    await first;
    await new Promise(r => setTimeout(r, 10));
    expect(events.some(e => e.endsWith(":queued"))).toBe(false);
    expect(events.at(-1)).toMatch(/:third$/);
    pending[1].resolve("t");
    await third;
  });

  it("abort of a started op rejects the caller promptly but holds the queue until it settles", async () => {
    const controller = new AbortController();
    const started = getAsyncAuthSecretStore().read("started", controller.signal);
    const next = getAsyncAuthSecretStore().read("next");
    await new Promise(r => setTimeout(r, 5));
    controller.abort();
    await expect(started).rejects.toBeDefined();
    await new Promise(r => setTimeout(r, 5));
    expect(events).toHaveLength(1);
    pending[0].resolve(null);
    await new Promise(r => setTimeout(r, 5));
    expect(events).toHaveLength(2);
    pending[1].resolve(null);
    await next;
  });

  it("a failing task does not wedge the queue", async () => {
    await expect(runKeyringOperation(() => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(runKeyringOperation(async () => 7)).resolves.toBe(7);
  });

  it("test auth stores get queued async wrappers", async () => {
    process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = "memory";
    const store = getAsyncAuthSecretStore();
    await store.write("m", "v");
    await expect(store.read("m")).resolves.toBe("v");
    await store.remove("m");
    await expect(store.read("m")).resolves.toBeUndefined();
    const bearer = createAsyncSecureKeyringStore("svc");
    await bearer.write("b", "v");
    await expect(bearer.read("b")).resolves.toBe("v");
    expect(events).toHaveLength(0);
  });

  it("lanes are independent: an encrypted-file job runs while the native lane is stalled", async () => {
    const stalled = runKeyringJob({ lane: "native" }, () => new Promise<void>(resolve => { pending.push({ resolve: () => resolve() }); }));
    await expect(runKeyringJob({ lane: "encrypted-file" }, async () => "done")).resolves.toBe("done");
    pending[0].resolve(null);
    await stalled;
  });

  it("aborting a waiting job unlinks it immediately (pending count drops, task never runs)", async () => {
    const head = runKeyringJob({ key: "k" }, () => new Promise<void>(resolve => { pending.push({ resolve: () => resolve() }); }));
    const controller = new AbortController();
    let ran = false;
    const waiting = runKeyringJob({ key: "k", mutates: true, signal: controller.signal }, () => { ran = true; });
    expect(hasPendingKeyringJobs("k", { mutationsOnly: true })).toBe(true);
    controller.abort(new Error("stop"));
    await expect(waiting).rejects.toThrow("stop");
    expect(hasPendingKeyringJobs("k", { mutationsOnly: true })).toBe(false);
    expect(hasPendingKeyringJobs("k")).toBe(true);
    pending[0].resolve(null);
    await head;
    expect(ran).toBe(false);
    expect(hasPendingKeyringJobs("k")).toBe(false);
  });

  it("a started job ignores abort unless earlyReject; a preflight veto cancels without running", async () => {
    const controller = new AbortController();
    const started = runKeyringJob({ signal: controller.signal }, () => new Promise<string>(resolve => { pending.push({ resolve: () => resolve("committed") }); }));
    await new Promise(r => setTimeout(r, 5));
    controller.abort(new Error("late"));
    pending[0].resolve(null);
    await expect(started).resolves.toBe("committed");
    let ran = false;
    await expect(runKeyringJob({ preflight: () => { throw new Error("revoked"); } }, () => { ran = true; })).rejects.toThrow("revoked");
    expect(ran).toBe(false);
    await expect(runKeyringOperation(async () => 1)).resolves.toBe(1);
  });

  for (const [name, load] of [["OAuth", loadTestAsyncKeyringEntryClass], ["bearer", loadTestAsyncSecureKeyringEntryClass]] as const) {
    it(`${name} AsyncEntry loader falls back to the absolute-path native binding`, () => {
      const binding = { AsyncEntry: FakeAsyncEntry };
      const calls: string[] = [];
      const req = Object.assign((id: string) => {
        calls.push(id);
        if (id === "@napi-rs/keyring") throw new Error("loader failed");
        if (id.endsWith("keyring.darwin-arm64.node")) return binding;
        throw new Error("unexpected");
      }, { resolve: (id: string) => `/pkgs/${id}` });
      expect(load(req, "darwin", "arm64")).toBe(FakeAsyncEntry);
      expect(calls[1]).toBe("/pkgs/@napi-rs/keyring-darwin-arm64/keyring.darwin-arm64.node");
    });
  }
});
