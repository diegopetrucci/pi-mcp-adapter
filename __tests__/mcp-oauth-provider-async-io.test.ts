import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { McpOAuthProvider } from "../mcp-oauth-provider.ts";
import {
  OAuthCredentialCleanupError,
  backfillTokenIssuerAsync,
  beginOAuthRevocation,
  captureOAuthAuthority,
  getAuthEntryAsync,
  getAuthEntryFilePath,
  getOAuthStateAsync,
  hasPendingOAuthCredentialJobs,
  inspectAuthForUrlAsync,
  invalidateAuthEntryCache,
  removeAuthEntryAsync,
  resetAuthEntryCache,
  saveAuthEntryAsync,
  setTestAsyncKeyringEntryClass,
  setTestKeyringEntryClass,
  updateClientInfoAsync,
  updateTokensAsync,
  getAuthEntry,
  saveAuthEntry,
} from "../mcp-auth.ts";

const URL_ = "https://example.com/mcp";
const ENV_KEYS = [
  "PI_MCP_ADAPTER_TEST_AUTH_STORE",
  "PI_MCP_ADAPTER_DISABLE_AUTH_CACHE",
  "PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY",
  "PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY",
  "PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL",
  "PI_MCP_ADAPTER_KEYRING_RECOVERY_NODE",
  "PI_MCP_ADAPTER_KEYRING_RECOVERY_HELPER",
  "PI_MCP_ADAPTER_FAKE_KEYRING_STORE",
  "PI_MCP_ADAPTER_OAUTH_FILE_KEY",
  "PI_CODING_AGENT_DIR",
  "MCP_OAUTH_DIR",
] as const;

type Op = "get" | "set" | "del";
type Gate = { op: Op; test: (account: string) => boolean; started: () => void; release: Promise<void> };
type Failure = { op: Op; test: (account: string) => boolean; error: Error };
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 5));

describe("McpOAuthProvider credential I/O: whole-operation async jobs", () => {
  const saved: Record<string, string | undefined> = {};
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const backing = new Map<string, string>();
  let syncCalls: string[];
  let asyncCalls: string[];
  let gates: Gate[];
  let failures: Failure[];
  let dir: string;
  const openGates: (() => void)[] = [];

  /** Hold the first matching native call until release(); `get` returns its call-time snapshot. */
  function gate(op: Op, test: (account: string) => boolean = () => true) {
    let release!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    gates.push({ op, test, started, release: new Promise<void>(resolve => { release = resolve; }) });
    openGates.push(release);
    return { started: startedPromise, release };
  }
  const failOnce = (op: Op, test: (account: string) => boolean, message = "injected failure") => failures.push({ op, test, error: new Error(message) });

  async function intercept(op: Op, account: string): Promise<void> {
    const failure = failures.findIndex(f => f.op === op && f.test(account));
    if (failure !== -1) throw failures.splice(failure, 1)[0]!.error;
    const index = gates.findIndex(g => g.op === op && g.test(account));
    if (index === -1) return;
    const [g] = gates.splice(index, 1);
    g!.started();
    await g!.release;
  }

  class FakeSyncEntry {
    getPassword(): string | null { syncCalls.push("get"); return null; }
    setPassword(): void { syncCalls.push("set"); }
    deleteCredential(): boolean { syncCalls.push("del"); return false; }
  }
  class FakeAsyncEntry {
    constructor(readonly service: string, readonly account: string) {}
    async getPassword(): Promise<string | null> {
      asyncCalls.push(`get:${this.account}`);
      const snapshot = backing.get(this.account) ?? null;
      await intercept("get", this.account);
      return snapshot;
    }
    async setPassword(p: string): Promise<void> { asyncCalls.push(`set:${this.account}`); await intercept("set", this.account); backing.set(this.account, p); }
    async deleteCredential(): Promise<boolean> { asyncCalls.push(`del:${this.account}`); await intercept("del", this.account); return backing.delete(this.account); }
  }

  const newProvider = (name: string, config = {}, authority?: () => void) =>
    new McpOAuthProvider(name, URL_, config, { onRedirect: async () => {} }, undefined, authority);
  const withIssuer = async (p: McpOAuthProvider) => { await p.saveDiscoveryState({ authorizationServerUrl: "https://as.example.com" } as never); return p; };
  const rootOf = (name: string) => [...backing.entries()].find(([account, v]) => !account.includes(".chunk.") && v.includes(name))?.[0];
  const stored = (account: string) => JSON.parse(backing.get(account)!);
  const lastWrite = () => asyncCalls.filter(c => c.startsWith("set:")).length;

  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    delete process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
    process.env.PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY = "1";
    dir = mkdtempSync(join(tmpdir(), "pi-mcp-provider-async-"));
    process.env.MCP_OAUTH_DIR = dir;
    backing.clear();
    syncCalls = []; asyncCalls = []; gates = []; failures = [];
    setTestKeyringEntryClass(FakeSyncEntry);
    setTestAsyncKeyringEntryClass(FakeAsyncEntry);
    resetAuthEntryCache();
  });
  afterEach(async () => {
    for (const release of openGates) release();
    openGates.length = 0;
    await tick();
    Object.defineProperty(process, "platform", platform);
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    setTestKeyringEntryClass(undefined);
    setTestAsyncKeyringEntryClass(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  for (const cacheMode of ["disabled", "enabled"] as const) {
    describe(`cache ${cacheMode}`, () => {
      beforeEach(() => {
        if (cacheMode === "disabled") process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
        else delete process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE;
      });

      it("provider reads, saves, backfills issuer and invalidates without any sync native call", async () => {
        await saveAuthEntryAsync("s", { tokens: { accessToken: "t1", refreshToken: "r1" }, clientInfo: { clientId: "c", clientSecret: "sec", redirectUris: ["http://127.0.0.1:19876/callback"] } }, URL_);
        resetAuthEntryCache();
        const provider = await withIssuer(newProvider("s"));
        expect((await provider.tokens())?.access_token).toBe("t1");
        expect((await provider.clientInformation())?.client_id).toBe("c");
        await provider.saveTokens({ access_token: "t2", token_type: "Bearer", refresh_token: "r2" });
        await provider.saveClientInformation({ client_id: "c2", redirect_uris: [] } as never);
        await provider.invalidateCredentials("verifier");
        await provider.invalidateCredentials("tokens");
        expect(await provider.tokens()).toBeUndefined();
        await provider.invalidateCredentials("all");
        expect(syncCalls).toEqual([]);
        expect(asyncCalls.length).toBeGreaterThan(0);
        expect(backing.size).toBe(0);
      });

      it("adopts a token replaced by another process after rejecting the old one", async () => {
        await saveAuthEntryAsync("s", { tokens: { accessToken: "old" } }, URL_);
        const provider = newProvider("s");
        expect((await provider.tokens({} as never))?.access_token).toBe("old");
        await provider.invalidateCredentials("tokens");
        expect(await provider.tokens()).toBeUndefined();
        backing.set(rootOf("old")!, JSON.stringify({ tokens: { accessToken: "new" }, serverUrl: URL_ }));
        expect((await provider.tokens())?.access_token).toBe("new");
        expect(syncCalls).toEqual([]);
      });

      it("concurrent token and client-info updates both survive", async () => {
        await saveAuthEntryAsync("s", { serverUrl: URL_ }, URL_);
        resetAuthEntryCache();
        const blocker = gate("get");
        const first = getAuthEntryAsync("s", URL_); // holds the lane
        await blocker.started;
        const tokens = updateTokensAsync("s", { accessToken: "tok" }, URL_);
        const client = updateClientInfoAsync("s", { clientId: "cid" }, URL_);
        blocker.release();
        await Promise.all([first, tokens, client]);
        const entry = await getAuthEntryAsync("s", URL_);
        expect(entry?.tokens?.accessToken).toBe("tok");
        expect(entry?.clientInfo?.clientId).toBe("cid");
        expect(stored(rootOf("tok")!).clientInfo.clientId).toBe("cid");
      });

      it("a read admitted after a queued save/removal observes it (presence and absence)", async () => {
        await saveAuthEntryAsync("s", { tokens: { accessToken: "old" } }, URL_);
        await getAuthEntryAsync("s", URL_); // warm cache when enabled
        const hold = gate("set");
        const save = updateTokensAsync("s", { accessToken: "new" }, URL_);
        await hold.started;
        const afterSave = getAuthEntryAsync("s", URL_);
        hold.release();
        await save;
        expect((await afterSave)?.tokens?.accessToken).toBe("new");

        const holdDel = gate("del");
        const removal = removeAuthEntryAsync("s", URL_);
        await holdDel.started;
        const afterRemoval = getAuthEntryAsync("s", URL_);
        holdDel.release();
        await removal;
        expect(await afterRemoval).toBeUndefined();
      });

      it("a read ordered before a concurrent save may return the earlier value but never publishes it", async () => {
        await saveAuthEntryAsync("s", { tokens: { accessToken: "old" } }, URL_);
        resetAuthEntryCache();
        const hold = gate("get");
        const early = getAuthEntryAsync("s", URL_);
        await hold.started;
        const save = updateTokensAsync("s", { accessToken: "newer" }, URL_);
        hold.release();
        expect((await early)?.tokens?.accessToken).toBe("old");
        await save;
        expect((await getAuthEntryAsync("s", URL_))?.tokens?.accessToken).toBe("newer");
      });

      it("an out-of-queue invalidation during a read prevents publishing that read", async () => {
        await saveAuthEntryAsync("s", { tokens: { accessToken: "a" } }, URL_);
        resetAuthEntryCache();
        const hold = gate("get");
        const read = getAuthEntryAsync("s", URL_);
        await hold.started;
        invalidateAuthEntryCache("s");
        backing.set(rootOf("\"a\"")!, JSON.stringify({ tokens: { accessToken: "b" }, serverUrl: URL_ }));
        hold.release();
        // The stale snapshot is never used: the job re-reads inside itself and sees the newer state.
        expect((await read)?.tokens?.accessToken).toBe("b");
        expect((await getAuthEntryAsync("s", URL_))?.tokens?.accessToken).toBe("b");
      });

      describe("issuer backfill is a conditional patch", () => {
        it("racing a token refresh: no rollback, newer token returned", async () => {
          await saveAuthEntryAsync("s", { tokens: { accessToken: "t1", refreshToken: "r1" } }, URL_);
          resetAuthEntryCache();
          const provider = await withIssuer(newProvider("s"));
          const hold = gate("get");
          const pending = provider.tokens();
          await hold.started;
          const refresh = updateTokensAsync("s", { accessToken: "t2", refreshToken: "r2" }, URL_);
          hold.release();
          expect((await pending)?.access_token).toBe("t2");
          await refresh;
          expect(stored(rootOf("t2")!).tokens).toMatchObject({ accessToken: "t2", refreshToken: "r2" });
          expect(stored(rootOf("t2")!).tokens.issuer).toBeUndefined();
        });

        it("backfills the observed token when nothing raced", async () => {
          await saveAuthEntryAsync("s", { tokens: { accessToken: "t1" } }, URL_);
          resetAuthEntryCache();
          const provider = await withIssuer(newProvider("s"));
          expect((await provider.tokens())?.access_token).toBe("t1");
          expect(stored(rootOf("t1")!).tokens.issuer).toBeDefined();
        });

        it("racing a save for another URL: that entry stays independent and unbound, this URL's binding is unaffected", async () => {
          await saveAuthEntryAsync("s", { tokens: { accessToken: "t1" } }, URL_);
          resetAuthEntryCache();
          const provider = await withIssuer(newProvider("s"));
          const hold = gate("get");
          const pending = provider.tokens();
          await hold.started;
          const other = updateTokensAsync("s", { accessToken: "other-url" }, "https://other.example.com/mcp");
          hold.release();
          expect((await pending)?.access_token).toBe("t1");
          await other;
          const entry = stored(rootOf("other-url")!);
          expect(entry.serverUrl).toBe("https://other.example.com/mcp");
          expect(entry.tokens.issuer).toBeUndefined();
          expect(stored(rootOf("t1")!).tokens.issuer).toBeDefined();
        });

        it("racing an issuer replacement: the new issuer is not overwritten and the mismatch surfaces", async () => {
          await saveAuthEntryAsync("s", { tokens: { accessToken: "t1" } }, URL_);
          resetAuthEntryCache();
          const provider = await withIssuer(newProvider("s"));
          const hold = gate("get");
          const pending = provider.tokens();
          const assertion = expect(pending).rejects.toThrow(/issuer changed/);
          await hold.started;
          const replace = updateTokensAsync("s", { accessToken: "t2", issuer: "https://new-as.example.com" }, URL_);
          hold.release();
          await assertion;
          await replace;
          expect(stored(rootOf("t2")!).tokens.issuer).toBe("https://new-as.example.com");
        });

        it("racing a client re-registration: the new registration wins, the old is never written back", async () => {
          await saveAuthEntryAsync("s", { clientInfo: { clientId: "c1", clientSecret: "s1", redirectUris: [] }, serverUrl: URL_ }, URL_);
          resetAuthEntryCache();
          const provider = await withIssuer(newProvider("s"));
          const hold = gate("get");
          const pending = provider.clientInformation();
          await hold.started;
          const reregister = updateClientInfoAsync("s", { clientId: "c2", clientSecret: "s2", redirectUris: [] }, URL_);
          hold.release();
          expect((await pending)?.client_id).toBe("c2");
          await reregister;
          expect(stored(rootOf("c2")!).clientInfo.clientId).toBe("c2");
          expect(JSON.stringify(stored(rootOf("c2")!))).not.toContain("c1");
        });

        it.each([
          ["a configured-client stub", { clientId: "c1" }],
          ["an expired registration", { clientId: "c1", clientSecret: "s2", clientIdIssuedAt: 1, clientSecretExpiresAt: 2, redirectUris: [] }],
        ])("racing a replacement of the same client ID by %s: it is not exposed", async (_label, replacement) => {
          await saveAuthEntryAsync("s", { clientInfo: { clientId: "c1", clientSecret: "s1", redirectUris: [] }, serverUrl: URL_ }, URL_);
          resetAuthEntryCache();
          const provider = await withIssuer(newProvider("s"));
          const hold = gate("get");
          const pending = provider.clientInformation();
          await hold.started;
          const replace = updateClientInfoAsync("s", replacement, URL_);
          hold.release();
          expect(await pending).toBeUndefined();
          await replace;
        });

        it("backfill job returns the validated stored entry and skips when the observed token changed", async () => {
          await saveAuthEntryAsync("s", { tokens: { accessToken: "t2" } }, URL_);
          const result = await backfillTokenIssuerAsync("s", URL_, "t1", "https://as.example.com", () => true);
          expect(result?.tokens).toEqual({ accessToken: "t2" });
          expect(lastWrite()).toBe(1); // only the seed write
        });
      });
    });
  }

  describe("cancellation vs commit and authority", () => {
    it("a revoked authority while a job waits cancels it without any write", async () => {
      const hold = gate("get");
      const blocker = getAuthEntryAsync("s", URL_, undefined, {}, { migrateLegacy: false });
      await hold.started;
      const authority = captureOAuthAuthority("s");
      const save = updateTokensAsync("s", { accessToken: "late" }, URL_, undefined, { authority });
      const release = beginOAuthRevocation("s");
      hold.release();
      await blocker;
      await expect(save).rejects.toThrow(/no longer active/);
      release();
      expect(asyncCalls.some(c => c.startsWith("set:"))).toBe(false);
    });

    it("a logout clear queued behind an in-flight save runs after it (no resurrection)", async () => {
      const hold = gate("set");
      const save = updateTokensAsync("s", { accessToken: "inflight" }, URL_);
      await hold.started;
      expect(hasPendingOAuthCredentialJobs("s")).toBe(true);
      const clear = removeAuthEntryAsync("s", URL_);
      hold.release();
      await Promise.all([save, clear]);
      expect(await getAuthEntryAsync("s", URL_)).toBeUndefined();
      expect(backing.size).toBe(0);
      await tick();
      expect(hasPendingOAuthCredentialJobs("s")).toBe(false);
    });

    it("abort after a mutation started does not cancel it: it commits, then the caller sees the abort", async () => {
      const controller = new AbortController();
      const hold = gate("set");
      const save = updateTokensAsync("s", { accessToken: "committed" }, URL_, undefined, { signal: controller.signal });
      const outcome = save.then(() => "ok", (e: unknown) => e);
      await hold.started;
      controller.abort(new Error("stop"));
      hold.release();
      expect(((await outcome) as Error).message).toBe("stop");
      expect(stored(rootOf("committed")!).tokens.accessToken).toBe("committed");
      expect((await getAuthEntryAsync("s", URL_))?.tokens?.accessToken).toBe("committed");
    });

    it("an aborted waiting reader rejects early and leaves the queue", async () => {
      const hold = gate("get");
      const first = getAuthEntryAsync("s", URL_);
      await hold.started;
      const controller = new AbortController();
      const waiting = getAuthEntryAsync("s", URL_, undefined, { signal: controller.signal });
      controller.abort(new Error("stop"));
      await expect(waiting).rejects.toThrow("stop");
      hold.release();
      await first;
      expect(asyncCalls.filter(c => c.startsWith("get:"))).toHaveLength(1);
    });

    it("an aborted in-flight reader rejects promptly while the lane stays held until the native call settles", async () => {
      const hold = gate("get");
      const controller = new AbortController();
      const read = getAuthEntryAsync("s", URL_, undefined, { signal: controller.signal });
      await hold.started;
      const next = getAuthEntryAsync("t", URL_);
      controller.abort(new Error("stop"));
      await expect(read).rejects.toThrow("stop");
      await tick();
      expect(asyncCalls.filter(c => c.startsWith("get:"))).toHaveLength(1);
      hold.release();
      await next;
    });

    it("provider invalidateCredentials('all') is checked against provider authority at execution", async () => {
      await saveAuthEntryAsync("s", { tokens: { accessToken: "keep" } }, URL_);
      const hold = gate("get");
      const blocker = getAuthEntryAsync("s", URL_, undefined, {}, { migrateLegacy: false });
      await hold.started;
      const provider = newProvider("s");
      const clear = provider.invalidateCredentials("all");
      const release = beginOAuthRevocation("s");
      hold.release();
      await blocker;
      await expect(clear).rejects.toThrow(/no longer active/);
      release();
      expect(stored(rootOf("keep")!).tokens.accessToken).toBe("keep");
    });
  });

  describe("chunk integrity (Windows chunking) at failure boundaries", () => {
    const big = (c: string) => ({ tokens: { accessToken: c.repeat(3500) } });
    const isChunk = (a: string) => a.includes(".chunk.");

    function assertRootsResolve() {
      for (const [account, value] of backing) {
        if (isChunk(account)) continue;
        const parsed = JSON.parse(value);
        if (parsed.__piMcpAdapterOAuthChunked !== 1) continue;
        for (let i = 0; i < parsed.chunkCount; i++) expect(backing.has(`${account}.chunk.${parsed.chunkDigest}.${i}`)).toBe(true);
      }
    }
    async function expectReadsOneOf(expected: string[]) {
      const entry = await getAuthEntryAsync("big", URL_);
      expect(expected).toContain(entry?.tokens?.accessToken[0]);
      assertRootsResolve();
    }

    beforeEach(() => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
    });

    it("a failure at a new chunk removes the abandoned new chunks and keeps the old root intact", async () => {
      await saveAuthEntryAsync("big", big("x"), URL_);
      const before = new Map(backing);
      let n = 0;
      failures.push({ op: "set", test: () => ++n === 2, error: new Error("injected") });
      await expect(saveAuthEntryAsync("big", big("y"), URL_)).rejects.toThrow(/Failed to write/);
      expect(new Map(backing)).toEqual(before);
      await expectReadsOneOf(["x"]);
    });

    it("a failure while cleaning the old chunks after the root switched only leaves orphans", async () => {
      await saveAuthEntryAsync("big", big("x"), URL_);
      failOnce("del", isChunk);
      await expect(saveAuthEntryAsync("big", big("y"), URL_)).resolves.toBeUndefined();
      await expectReadsOneOf(["y"]);
    });

    it("a root-write failure leaves orphans, never a live manifest with missing chunks", async () => {
      await saveAuthEntryAsync("big", big("x"), URL_);
      failOnce("set", account => !isChunk(account));
      await expect(saveAuthEntryAsync("big", big("y"), URL_)).rejects.toThrow(/Failed to write/);
      await expectReadsOneOf(["x"]);
    });

    it("rewriting an unchanged digest never deletes chunks the live root references", async () => {
      await saveAuthEntryAsync("big", big("x"), URL_);
      const before = new Map(backing);
      failOnce("set", account => !isChunk(account)); // root rewrite fails after chunk rewrites
      await expect(saveAuthEntryAsync("big", big("x"), URL_)).rejects.toThrow(/Failed to write/);
      expect(new Map(backing)).toEqual(before);
      await expectReadsOneOf(["x"]);
      let n = 0;
      failures.push({ op: "set", test: () => ++n === 2, error: new Error("chunk fail") }); // fails a chunk of the same digest
      await expect(saveAuthEntryAsync("big", big("x"), URL_)).rejects.toThrow(/Failed to write/);
      await expectReadsOneOf(["x"]);
      await saveAuthEntryAsync("big", big("x"), URL_); // clean same-digest rewrite
      expect(new Map(backing)).toEqual(before);
    });

    it("removal unlinks the root before the chunks; a chunk cleanup failure is reported distinctly and leaves only orphans", async () => {
      await saveAuthEntryAsync("big", big("x"), URL_);
      const order: string[] = [];
      const origDel = FakeAsyncEntry.prototype.deleteCredential;
      FakeAsyncEntry.prototype.deleteCredential = async function (this: FakeAsyncEntry) { order.push(isChunk(this.account) ? "chunk" : "root"); return origDel.call(this); };
      try {
        failOnce("del", isChunk);
        await expect(removeAuthEntryAsync("big", URL_)).rejects.toBeInstanceOf(OAuthCredentialCleanupError);
      } finally {
        FakeAsyncEntry.prototype.deleteCredential = origDel;
      }
      expect(order[0]).toBe("root");
      expect(await getAuthEntryAsync("big", URL_)).toBeUndefined();
      assertRootsResolve();
    });

    it("a root removal failure leaves root and chunks intact", async () => {
      await saveAuthEntryAsync("big", big("x"), URL_);
      failOnce("del", account => !isChunk(account));
      await expect(removeAuthEntryAsync("big", URL_)).rejects.toThrow(/Failed to remove/);
      await expectReadsOneOf(["x"]);
    });
  });

  describe("store selection and lanes", () => {
    it("an unknown test-store mode never reaches the sync Entry", async () => {
      process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = "not-a-real-mode";
      process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
      await updateTokensAsync("s", { accessToken: "t" }, URL_);
      expect((await getAuthEntryAsync("s", URL_))?.tokens?.accessToken).toBe("t");
      await removeAuthEntryAsync("s", URL_);
      expect(syncCalls).toEqual([]);
      expect(asyncCalls.length).toBeGreaterThan(0);
    });

    it("encrypted-file operations complete while native I/O is stalled", async () => {
      const key = Buffer.alloc(32, 7).toString("base64");
      process.env.PI_CODING_AGENT_DIR = dir;
      process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY = key;
      const hold = gate("get");
      const stalled = getAuthEntryAsync("native", URL_);
      await hold.started;
      const options = { credentialStore: "encrypted-file" as const };
      await updateTokensAsync("enc", { accessToken: "file-token" }, URL_, options);
      expect((await getAuthEntryAsync("enc", URL_, options))?.tokens?.accessToken).toBe("file-token");
      await removeAuthEntryAsync("enc", URL_, options);
      expect(await getAuthEntryAsync("enc", URL_, options)).toBeUndefined();
      hold.release();
      await stalled;
    });

    it("an aborted queued job is unlinked at once and never starts", async () => {
      const hold = gate("get");
      const first = getAuthEntryAsync("a", URL_);
      await hold.started;
      const controller = new AbortController();
      const queued = updateTokensAsync("b", { accessToken: "secret-payload" }, URL_, undefined, { signal: controller.signal });
      expect(hasPendingOAuthCredentialJobs("b")).toBe(true);
      controller.abort(new Error("stop"));
      await expect(queued).rejects.toThrow("stop");
      expect(hasPendingOAuthCredentialJobs("b")).toBe(false);
      hold.release();
      await first;
      expect(asyncCalls.some(c => c.startsWith("set:"))).toBe(false);
    });
  });

  describe("status-only inspect and state reads", () => {
    it("is fresh, bypasses and never publishes to the cache, and does not migrate or delete legacy entries", async () => {
      delete process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE;
      const file = getAuthEntryFilePath("leg");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ tokens: { accessToken: "legacy" }, serverUrl: URL_ }));
      const status = await inspectAuthForUrlAsync("leg", URL_);
      expect(status.status).toBe("present");
      expect(asyncCalls.some(c => c.startsWith("set:"))).toBe(false);
      expect(backing.size).toBe(0);
      expect(readFileSync(file, "utf8")).toContain("legacy");
      // Not published: a normal read still performs I/O (and then migrates).
      asyncCalls.length = 0;
      await getAuthEntryAsync("leg", URL_);
      expect(asyncCalls.length).toBeGreaterThan(0);
      expect(syncCalls).toEqual([]);
    });

    it("reports unavailable store as status instead of throwing, and reads oauth state", async () => {
      await saveAuthEntryAsync("s", { oauthState: "st" }, URL_);
      expect(await getOAuthStateAsync("s", URL_)).toBe("st");
      failOnce("get", () => true, "keychain locked");
      const status = await inspectAuthForUrlAsync("s", URL_);
      expect(status.status).toBe("unavailable");
    });
  });

  it("applies Linux KeyRevoked recovery to async read/write/remove inside jobs", async () => {
    process.env.PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY = "1";
    delete process.env.PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY;
    const keyctl = join(dir, "keyctl");
    const helper = join(dir, "helper.cjs");
    const store = join(dir, "store.json");
    writeFileSync(keyctl, `#!/usr/bin/env bash\nshift 2\nexec "$@"\n`);
    chmodSync(keyctl, 0o755);
    writeFileSync(helper, `const fs=require('node:fs');const i=JSON.parse(fs.readFileSync(0,'utf8'));
const p=process.env.PI_MCP_ADAPTER_FAKE_KEYRING_STORE;const s=fs.existsSync(p)?JSON.parse(fs.readFileSync(p,'utf8')):{};
if(i.operation==='read'){const v=s[i.account];process.stdout.write(JSON.stringify(v===undefined?{ok:true,found:false}:{ok:true,found:true,value:v})+'\\n')}
else{if(i.operation==='write')s[i.account]=i.payload;else delete s[i.account];fs.writeFileSync(p,JSON.stringify(s));process.stdout.write('{"ok":true}\\n')}`);
    process.env.PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL = keyctl;
    process.env.PI_MCP_ADAPTER_KEYRING_RECOVERY_NODE = process.execPath;
    process.env.PI_MCP_ADAPTER_KEYRING_RECOVERY_HELPER = helper;
    process.env.PI_MCP_ADAPTER_FAKE_KEYRING_STORE = store;
    process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
    const revoked = new Error("Couldn't access platform storage: KeyRevoked", { cause: new Error("KeyRevoked") });
    for (const op of ["get", "set", "del"] as const) for (let i = 0; i < 6; i++) failures.push({ op, test: () => true, error: revoked });

    const provider = newProvider("rec");
    await provider.saveTokens({ access_token: "tok", token_type: "Bearer" });
    expect((await provider.tokens())?.access_token).toBe("tok");
    expect(Object.keys(JSON.parse(readFileSync(store, "utf8")))).toHaveLength(1);
    await provider.invalidateCredentials("all");
    expect(JSON.parse(readFileSync(store, "utf8"))).toEqual({});
    expect(syncCalls).toEqual([]);
  });

  describe("review corrections: unknown manifests, persistent-state guard, stubs, async recovery, rejection", () => {
    const big = (c: string) => ({ tokens: { accessToken: c.repeat(3500) } });
    const isChunk = (a: string) => a.includes(".chunk.");
    const resolves = () => {
      for (const [account, value] of backing) {
        if (isChunk(account)) continue;
        const parsed = JSON.parse(value);
        if (parsed.__piMcpAdapterOAuthChunked !== 1) continue;
        for (let i = 0; i < parsed.chunkCount; i++) expect(backing.has(`${account}.chunk.${parsed.chunkDigest}.${i}`)).toBe(true);
      }
    };

    it("1: a failed root read is UNKNOWN, not absent: same-digest rewrite with failing root read + chunk write keeps the old chunks (async)", async () => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
      await saveAuthEntryAsync("big", big("x"), URL_);
      const before = new Map(backing);
      failOnce("get", account => !isChunk(account));
      failOnce("set", isChunk);
      await expect(saveAuthEntryAsync("big", big("x"), URL_)).rejects.toThrow(/Failed to write/);
      expect(new Map(backing)).toEqual(before);
      expect((await getAuthEntryAsync("big", URL_))?.tokens?.accessToken[0]).toBe("x");
      resolves();
    });

    it("1: same safeguard on the shared sync write path", () => {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
      const mem = new Map<string, string>();
      let failRootReads = 0; // the sync store retries a failed read once
      let failChunkWrite = false;
      class SyncMem {
        constructor(readonly service: string, readonly account: string) {}
        getPassword(): string | null {
          if (failRootReads > 0 && !isChunk(this.account)) { failRootReads--; throw new Error("read failed"); }
          return mem.get(this.account) ?? null;
        }
        setPassword(p: string): void {
          if (failChunkWrite && isChunk(this.account)) { failChunkWrite = false; throw new Error("chunk failed"); }
          mem.set(this.account, p);
        }
        deleteCredential(): boolean { return mem.delete(this.account); }
      }
      setTestKeyringEntryClass(SyncMem);
      saveAuthEntry("bigs", big("x"), URL_);
      const before = new Map(mem);
      failRootReads = 2;
      failChunkWrite = true;
      expect(() => saveAuthEntry("bigs", big("x"), URL_)).toThrow(/Failed to write/);
      expect(new Map(mem)).toEqual(before);
      expect(getAuthEntry("bigs", URL_)?.tokens?.accessToken[0]).toBe("x");
    });

    it("2: an out-of-queue invalidation during a client-info update's read never lets the stale read overwrite a newer token", async () => {
      await saveAuthEntryAsync("s", { tokens: { accessToken: "a" } }, URL_);
      resetAuthEntryCache();
      const hold = gate("get");
      const update = updateClientInfoAsync("s", { clientId: "cid" }, URL_);
      await hold.started;
      invalidateAuthEntryCache("s");
      backing.set(rootOf("\"a\"")!, JSON.stringify({ tokens: { accessToken: "b" }, serverUrl: URL_ }));
      hold.release();
      await update;
      const entry = await getAuthEntryAsync("s", URL_);
      expect(entry?.tokens?.accessToken).toBe("b");
      expect(entry?.clientInfo?.clientId).toBe("cid");
    });

    it("2: authority revoked during the manifest lookup prevents the first write", async () => {
      let revoked = false;
      const authority = () => { if (revoked) throw new Error("revoked"); };
      const hold = gate("get"); // the write's manifest lookup
      const save = saveAuthEntryAsync("s", { tokens: { accessToken: "never" } }, URL_, undefined, { authority });
      await hold.started;
      revoked = true;
      hold.release();
      await expect(save).rejects.toThrow("revoked");
      expect(asyncCalls.some(c => c.startsWith("set:"))).toBe(false);
      expect(backing.size).toBe(0);
    });

    it("3: a configured-client stub is skipped (and its stale result discarded) when a queued save changed the same URL's entry", async () => {
      process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
      await saveAuthEntryAsync("s", { tokens: { accessToken: "old" } }, URL_);
      const provider = await withIssuer(newProvider("s", { clientId: "cid" }));
      const hold = gate("get");
      const info = provider.clientInformation();
      await hold.started;
      const refresh = updateTokensAsync("s", { accessToken: "new" }, URL_); // queued behind the read
      hold.release();
      expect((await info)?.client_id).toBe("cid");
      await refresh;
      const entry = await getAuthEntryAsync("s", URL_);
      expect(entry?.serverUrl).toBe(URL_);
      expect(entry?.tokens?.accessToken).toBe("new");
      expect(entry?.clientInfo).toBeUndefined(); // the stub write was skipped, not applied over the refreshed entry
      expect(JSON.stringify(entry)).not.toContain("secret");
    });

    it("3b: a queued save for another URL neither skips this URL's configured-client stub nor is touched by it", async () => {
      process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
      const OTHER = "https://other.example.com/mcp";
      await saveAuthEntryAsync("s", { tokens: { accessToken: "old" } }, URL_);
      const provider = await withIssuer(newProvider("s", { clientId: "cid" }));
      const hold = gate("get");
      const info = provider.clientInformation();
      await hold.started;
      const other = updateTokensAsync("s", { accessToken: "other-new" }, OTHER); // queued behind the read
      hold.release();
      expect((await info)?.client_id).toBe("cid");
      await other;
      const own = await getAuthEntryAsync("s", URL_);
      expect(own?.tokens?.accessToken).toBe("old");
      expect(own?.clientInfo).toMatchObject({ clientId: "cid", configPreRegistered: true });
      expect(JSON.stringify(own)).not.toContain("secret");
      const otherEntry = await getAuthEntryAsync("s", OTHER);
      expect(otherEntry?.tokens?.accessToken).toBe("other-new");
      expect(otherEntry?.clientInfo).toBeUndefined();
    });

    it("4: Linux recovery on async paths does not block the event loop or the encrypted-file lane", async () => {
      process.env.PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY = "1";
      delete process.env.PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY;
      process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
      const keyctl = join(dir, "keyctl");
      const helper = join(dir, "slow-helper.cjs");
      writeFileSync(keyctl, `#!/usr/bin/env bash\nshift 2\nexec "$@"\n`);
      chmodSync(keyctl, 0o755);
      writeFileSync(helper, `process.stdin.resume();process.stdin.on('data',()=>{});setTimeout(()=>process.stdout.write('{"ok":true,"found":false}\\n'),1200);`);
      process.env.PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL = keyctl;
      process.env.PI_MCP_ADAPTER_KEYRING_RECOVERY_NODE = process.execPath;
      process.env.PI_MCP_ADAPTER_KEYRING_RECOVERY_HELPER = helper;
      process.env.PI_CODING_AGENT_DIR = dir;
      process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY = Buffer.alloc(32, 7).toString("base64");
      failOnce("get", () => true, "Couldn't access platform storage: KeyRevoked");
      let settled = false;
      const t0 = Date.now();
      const recovering = getAuthEntryAsync("rec", URL_).then(v => { settled = true; return v; });
      await new Promise(resolve => setTimeout(resolve, 100)); // helper is now stalled
      const options = { credentialStore: "encrypted-file" as const };
      await updateTokensAsync("enc", { accessToken: "file-token" }, URL_, options);
      expect((await getAuthEntryAsync("enc", URL_, options))?.tokens?.accessToken).toBe("file-token");
      expect(Date.now() - t0).toBeLessThan(900);
      expect(settled).toBe(false);
      expect(await recovering).toBeUndefined();
    });

    it("5: a token invalidated during a stalled issuer backfill is not returned or recorded as pending", async () => {
      await saveAuthEntryAsync("s", { tokens: { accessToken: "t1" } }, URL_);
      resetAuthEntryCache();
      const provider = newProvider("s");
      expect((await provider.tokens({} as never))?.access_token).toBe("t1"); // pending = t1
      await withIssuer(provider);
      const hold = gate("set");
      const result = provider.tokens({} as never);
      await hold.started;
      await provider.invalidateCredentials("tokens");
      hold.release();
      expect(await result).toBeUndefined();
      expect(await provider.tokens()).toBeUndefined(); // still rejected, not adopted as pending
    });

    describe("6: deferred abort at chunk, root and removal boundaries (cache enabled)", () => {
      beforeEach(() => {
        Object.defineProperty(process, "platform", { value: "win32", configurable: true });
        delete process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE;
      });
      const abortAt = async (op: Op, test: (a: string) => boolean, run: (signal: AbortSignal) => Promise<unknown>) => {
        const controller = new AbortController();
        const hold = gate(op, test);
        const outcome = run(controller.signal).then(() => "ok", (e: unknown) => e);
        await hold.started;
        controller.abort(new Error("stop"));
        hold.release();
        expect(((await outcome) as Error).message).toBe("stop");
      };

      it("abort while a chunk write is in flight: write completes, roots resolve, cache reflects the commit", async () => {
        await saveAuthEntryAsync("big", big("x"), URL_);
        await abortAt("set", isChunk, signal => saveAuthEntryAsync("big", big("y"), URL_, undefined, { signal }));
        resolves();
        expect((await getAuthEntryAsync("big", URL_))?.tokens?.accessToken[0]).toBe("y");
      });

      it("abort while the root write is in flight: write completes, roots resolve, cache reflects the commit", async () => {
        await saveAuthEntryAsync("big", big("x"), URL_);
        await abortAt("set", a => !isChunk(a), signal => saveAuthEntryAsync("big", big("y"), URL_, undefined, { signal }));
        resolves();
        expect((await getAuthEntryAsync("big", URL_))?.tokens?.accessToken[0]).toBe("y");
        asyncCalls.length = 0;
        resetAuthEntryCache();
        expect((await getAuthEntryAsync("big", URL_))?.tokens?.accessToken[0]).toBe("y");
      });

      it("abort during removal (root, then chunk): removal completes and nothing live references missing chunks", async () => {
        await saveAuthEntryAsync("big", big("x"), URL_);
        await abortAt("del", a => !isChunk(a), signal => removeAuthEntryAsync("big", URL_, undefined, { signal }));
        resolves();
        expect(await getAuthEntryAsync("big", URL_)).toBeUndefined();
        await saveAuthEntryAsync("big", big("x"), URL_);
        await abortAt("del", isChunk, signal => removeAuthEntryAsync("big", URL_, undefined, { signal }));
        resolves();
        expect(await getAuthEntryAsync("big", URL_)).toBeUndefined();
      });
    });
  });

  describe("second-round corrections", () => {
    const OTHER = "https://other.example.com/mcp";

    it("1a: a configured-client stub for one URL never touches tokens refreshed for another URL while its read was pending", async () => {
      process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
      await saveAuthEntryAsync("s", { tokens: { accessToken: "old" } }, OTHER);
      const provider = await withIssuer(newProvider("s", { clientId: "cid" }));
      const hold = gate("get");
      const info = provider.clientInformation();
      await hold.started;
      const refresh = updateTokensAsync("s", { accessToken: "new" }, OTHER); // same observed URL/clientId/issuer tuple
      hold.release();
      await info;
      await refresh;
      const entry = await getAuthEntryAsync("s", OTHER);
      expect(entry?.serverUrl).toBe(OTHER);
      expect(entry?.tokens?.accessToken).toBe("new");
      expect(entry?.clientInfo).toBeUndefined();
    });

    it("1b: a skipped stub write still validates the winning same-URL issuer before exposing the configured secret", async () => {
      process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
      await saveAuthEntryAsync("s", { tokens: { accessToken: "t" } }, URL_);
      const provider = await withIssuer(newProvider("s", { clientId: "cid", clientSecret: "configured-secret" }));
      const hold = gate("get");
      const info = provider.clientInformation();
      await hold.started;
      const winner = updateClientInfoAsync("s", { clientId: "cid", issuer: "https://conflict.example.com" }, URL_);
      hold.release();
      await winner;
      await expect(info).rejects.toThrow(/issuer/i);
    });

    it("2: a removal vetoed after its manifest lookup deletes nothing and keeps the cache", async () => {
      delete process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE;
      await saveAuthEntryAsync("s", { tokens: { accessToken: "keep" } }, URL_);
      await getAuthEntryAsync("s", URL_);
      const file = getAuthEntryFilePath("s");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ tokens: { accessToken: "legacy" }, serverUrl: URL_ }));
      let revoked = false;
      const hold = gate("get"); // the manifest lookup
      const removal = removeAuthEntryAsync("s", URL_, undefined, { authority: () => { if (revoked) throw new Error("revoked"); } });
      await hold.started;
      revoked = true;
      hold.release();
      await expect(removal).rejects.toThrow("revoked");
      expect(asyncCalls.some(c => c.startsWith("del:"))).toBe(false);
      expect(readFileSync(file, "utf8")).toContain("legacy");
      const before = asyncCalls.length;
      expect((await getAuthEntryAsync("s", URL_))?.tokens?.accessToken).toBe("keep");
      expect(asyncCalls.length).toBe(before); // still served from the cache
    });

    it("3: a read-triggered migration that settles across a generation change evicts the cache", async () => {
      delete process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE;
      const file = getAuthEntryFilePath("s");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ tokens: { accessToken: "legacy" }, serverUrl: URL_ }));
      const hold = gate("set");
      const read = getAuthEntryAsync("s", URL_);
      await hold.started;
      saveAuthEntry("s", { tokens: { accessToken: "sync" } }, URL_); // out-of-queue writer: bumps generation, publishes cache
      hold.release();
      await read;
      const before = asyncCalls.length;
      await getAuthEntryAsync("s", URL_);
      expect(asyncCalls.length).toBeGreaterThan(before); // cache was evicted, so this read hit the store
    });

    it("4: rejecting an older token during the backfill does not suppress its replacement; full invalidation does", async () => {
      process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
      await saveAuthEntryAsync("s", { tokens: { accessToken: "t1" } }, URL_);
      const provider = newProvider("s");
      expect((await provider.tokens({} as never))?.access_token).toBe("t1"); // pending = t1
      await withIssuer(provider);
      backing.set(rootOf("t1")!, JSON.stringify({ tokens: { accessToken: "t2" }, serverUrl: URL_ }));
      const hold = gate("set");
      const result = provider.tokens({} as never);
      await hold.started;
      await provider.invalidateCredentials("tokens"); // rejects t1, not t2
      hold.release();
      expect((await result)?.access_token).toBe("t2");

      backing.set(rootOf("t2")!, JSON.stringify({ tokens: { accessToken: "t3" }, serverUrl: URL_ }));
      const hold2 = gate("set");
      const second = provider.tokens({} as never);
      await hold2.started;
      const all = provider.invalidateCredentials("all");
      hold2.release();
      expect(await second).toBeUndefined();
      await all;
    });
  });
});
