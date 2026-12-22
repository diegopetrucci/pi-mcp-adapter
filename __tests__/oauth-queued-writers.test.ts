import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { McpOAuthProvider } from "../mcp-oauth-provider.ts";
import { removeAuth, getValidToken } from "../mcp-auth-flow.ts";
import { updateMcpOAuthTokensForUrl } from "../oauth.ts";
import { setPiMcpConfigEnabled } from "../config.ts";
import { updateTokensAsync } from "../mcp-auth.ts";
import { importPiSignIn, offerPiSignInImports } from "../pi-signin-import.ts";
import {
  getAuthEntryAsync,
  resetAuthEntryCache,
  saveAuthEntryAsync,
  setTestAsyncKeyringEntryClass,
  setTestKeyringEntryClass,
  updateClientInfoAsync,
} from "../mcp-auth.ts";

const URL_ = "https://example.com/mcp";
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 5));

describe("remaining OAuth credential writers go through the queue", () => {
  const backing = new Map<string, string>();
  let syncCalls: string[];
  let gates: { op: string; started: () => void; release: Promise<void> }[];
  const openGates: (() => void)[] = [];
  let dir: string;
  const prevDir = process.env.MCP_OAUTH_DIR;
  const prevStore = process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
  const prevRecovery = process.env.PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY;

  function gate(op: string) {
    let release!: () => void;
    let started!: () => void;
    const startedPromise = new Promise<void>(r => { started = r; });
    gates.push({ op, started, release: new Promise<void>(r => { release = r; }) });
    openGates.push(release);
    return { started: startedPromise, release };
  }
  async function intercept(op: string) {
    const i = gates.findIndex(g => g.op === op);
    if (i === -1) return;
    const [g] = gates.splice(i, 1);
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
    async getPassword(): Promise<string | null> { const s = backing.get(this.account) ?? null; await intercept("get"); return s; }
    async setPassword(p: string): Promise<void> { await intercept("set"); backing.set(this.account, p); }
    async deleteCredential(): Promise<boolean> { await intercept("del"); return backing.delete(this.account); }
  }
  const provider = (name: string) => new McpOAuthProvider(name, URL_, {}, { onRedirect: async () => {} });

  beforeEach(() => {
    delete process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE;
    process.env.PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY = "1";
    dir = mkdtempSync(join(tmpdir(), "pi-mcp-queued-writers-"));
    process.env.MCP_OAUTH_DIR = dir;
    backing.clear(); syncCalls = []; gates = [];
    setTestKeyringEntryClass(FakeSyncEntry);
    setTestAsyncKeyringEntryClass(FakeAsyncEntry);
    resetAuthEntryCache();
  });
  afterEach(async () => {
    for (const r of openGates) r();
    openGates.length = 0;
    await tick();
    setTestKeyringEntryClass(undefined);
    setTestAsyncKeyringEntryClass(undefined);
    const restore = (k: string, v: string | undefined) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore("MCP_OAUTH_DIR", prevDir);
    restore("PI_MCP_ADAPTER_TEST_AUTH_STORE", prevStore);
    restore("PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY", prevRecovery);
    rmSync(dir, { recursive: true, force: true });
  });

  it("removeAuth waits for a stalled native write, ends empty, and a stale provider cannot save or clear a later login", async () => {
    const old = provider("s");
    await saveAuthEntryAsync("s", { tokens: { accessToken: "t0" } }, URL_);
    const hold = gate("set");
    const inflight = updateClientInfoAsync("s", { clientId: "c" }, URL_);
    await hold.started;

    let done = false;
    const logout = removeAuth("s", URL_).then(() => { done = true; });
    await tick(); await tick();
    expect(done).toBe(false);
    hold.release();
    await inflight.catch(() => {});
    await logout;
    expect(done).toBe(true);
    expect(backing.size).toBe(0);
    expect(await getAuthEntryAsync("s", URL_)).toBeUndefined();

    await saveAuthEntryAsync("s", { tokens: { accessToken: "new-login" } }, URL_);
    await old.saveTokens({ access_token: "stale", token_type: "Bearer" }).catch(() => {});
    await old.invalidateCredentials("all").catch(() => {});
    expect((await getAuthEntryAsync("s", URL_))?.tokens?.accessToken).toBe("new-login");
    expect(syncCalls).toEqual([]);
  });

  it("updateMcpOAuthTokensForUrl is queued and does not lose a concurrent client-info update", async () => {
    await saveAuthEntryAsync("s", { serverUrl: URL_ }, URL_);
    resetAuthEntryCache();
    const hold = gate("get");
    const first = getAuthEntryAsync("s", URL_);
    await hold.started;
    const tokens = updateMcpOAuthTokensForUrl("s", URL_, { accessToken: "tok" });
    const client = updateClientInfoAsync("s", { clientId: "cid" }, URL_);
    hold.release();
    await Promise.all([first, tokens, client]);
    const entry = await getAuthEntryAsync("s", URL_);
    expect(entry?.tokens?.accessToken).toBe("tok");
    expect(entry?.clientInfo?.clientId).toBe("cid");
    expect(syncCalls).toEqual([]);
  });

  it("getValidToken reads through the queue (no sync native calls)", async () => {
    await saveAuthEntryAsync("s", { tokens: { accessToken: "ok", expiresAt: Date.now() / 1000 + 3600 } }, URL_);
    resetAuthEntryCache();
    expect((await getValidToken("s", URL_))?.accessToken).toBe("ok");
    expect(syncCalls).toEqual([]);
  });

  it("panel import fails fast with a busy error while a job is pending, and succeeds otherwise", async () => {
    const candidate = { serverName: "s", serverUrl: URL_, url: URL_, entry: { tokens: { accessToken: "pi" } } };
    await saveAuthEntryAsync("other", { serverUrl: URL_ }, URL_);
    const hold = gate("get");
    resetAuthEntryCache();
    const pending = getAuthEntryAsync("s", URL_);
    await hold.started;
    expect(() => importPiSignIn(candidate, {})).toThrow(/busy/i);
    expect(syncCalls).toEqual([]);
    hold.release();
    await pending;
    await tick();
    expect(importPiSignIn(candidate, {})).toBe(true);
  });

  describe("offerPiSignInImports", () => {
    const prevAgent = process.env.PI_CODING_AGENT_DIR;
    let agentDir: string;
    const config = { mcpServers: { s: { url: URL_, auth: "oauth" } } } as any;
    const ctx = (onSelect: () => void = () => {}) => ({
      hasUI: true,
      mode: "tui",
      cwd: dir,
      ui: { select: async () => { onSelect(); return "Import sign-in"; }, notify: () => {} },
    }) as any;

    beforeEach(() => {
      agentDir = join(dir, "agent");
      mkdirSync(agentDir, { recursive: true });
      process.env.PI_CODING_AGENT_DIR = agentDir;
      setPiMcpConfigEnabled(true);
      writeFileSync(join(agentDir, "mcp-auth.json"), JSON.stringify({ [URL_]: { tokens: { access_token: "pi-token" } } }));
    });
    afterEach(() => {
      if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prevAgent;
      setPiMcpConfigEnabled(false);
    });

    it("imports through the queue with no sync Entry calls", async () => {
      await offerPiSignInImports(ctx(), config);
      expect((await getAuthEntryAsync("s", URL_))?.tokens?.accessToken).toBe("pi-token");
      expect(syncCalls).toEqual([]);
    });

    it("check-and-save is one job: a provider save queued meanwhile is not overwritten", async () => {
      let hold!: ReturnType<typeof gate>;
      let provided!: Promise<void>;
      const offer = offerPiSignInImports(ctx(() => {
        // The import job starts after the prompt; stall its native read, then queue a provider save behind it.
        hold = gate("get");
      }), config);
      while (!hold) await tick();
      await hold.started;
      provided = updateTokensAsync("s", { accessToken: "provider-token" }, URL_);
      hold.release();
      await Promise.all([offer, provided]);
      expect((await getAuthEntryAsync("s", URL_))?.tokens?.accessToken).toBe("provider-token");
      expect(syncCalls).toEqual([]);
    });

    it("does not import over existing credentials", async () => {
      await saveAuthEntryAsync("s", { tokens: { accessToken: "mine" } }, URL_);
      await offerPiSignInImports(ctx(), config);
      expect((await getAuthEntryAsync("s", URL_))?.tokens?.accessToken).toBe("mine");
    });
  });
});
