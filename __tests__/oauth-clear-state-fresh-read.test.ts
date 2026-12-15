import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearOAuthStateIfAsync,
  getAuthEntryAsync,
  getTestAuthSecretStoreEntries,
  resetAuthEntryCache,
  resetTestAuthSecretStore,
  saveAuthEntryAsync,
  setTestAuthSecretStoreEntry,
} from "../mcp-auth.ts";
import { runKeyringJob } from "../keyring-queue.ts";

const URL_ = "https://example.com/mcp";

describe("clearOAuthStateIfAsync judges the persisted state with a fresh read", () => {
  const prevCache = process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE;
  beforeEach(() => {
    delete process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE; // the stale-cache path only exists with the cache on
    process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = "memory";
    resetTestAuthSecretStore();
    resetAuthEntryCache();
  });
  afterEach(() => {
    if (prevCache === undefined) delete process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE;
    else process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = prevCache;
    resetTestAuthSecretStore();
    resetAuthEntryCache();
  });

  it("keeps a newer oauthState written externally while the cleanup was queued", async () => {
    await saveAuthEntryAsync("srv", { tokens: { accessToken: "a" }, oauthState: "old" }, URL_);
    await getAuthEntryAsync("srv", URL_); // warm the cache with oauthState "old"

    let release!: () => void;
    const blocker = runKeyringJob({ lane: "native", key: "srv", mutates: true }, () => new Promise<void>((resolve) => { release = resolve; }));
    const cleanup = clearOAuthStateIfAsync("srv", URL_, "old");

    // Another process starts a new flow while the cleanup waits in the queue.
    const [account] = getTestAuthSecretStoreEntries()[0]!;
    setTestAuthSecretStoreEntry(account, JSON.stringify({ tokens: { accessToken: "a" }, oauthState: "new", serverUrl: URL_ }));
    release();
    await blocker;
    await cleanup;

    const entry = await getAuthEntryAsync("srv", URL_, undefined, {}, { migrateLegacy: false } as never);
    expect(entry?.oauthState).toBe("new");
  });
});
