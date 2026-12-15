import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import {
  clearAllCredentials,
  clearAllCredentialsAsync,
  clearCodeVerifier,
  clearCodeVerifierAsync,
  clearOAuthStateIfAsync,
  clearTokens,
  getAuthEntry,
  getAuthEntryAsync,
  getAuthEntryFilePath,
  getAuthForUrl,
  getAuthForUrlAsync,
  getAuthStorageOptions,
  getTestAuthSecretStoreEntries,
  getTestAuthSecretStoreReadCount,
  inspectAuthForUrl,
  inspectAuthForUrlAsync,
  invalidateAuthEntryCache,
  removeAuthEntry,
  resetAuthEntryCache,
  resetTestAuthSecretStore,
  saveAuthEntry,
  saveAuthEntryAsync,
  saveAuthEntryIfAbsentAsync,
  setTestAuthSecretStoreEntry,
  updateClientInfo,
  updateClientInfoAsync,
  updateCodeVerifier,
  updateOAuthState,
  updateTokens,
  updateTokensAsync,
  type AuthEntry,
} from "../mcp-auth.ts";
import { McpOAuthProvider } from "../mcp-oauth-provider.ts";
import { removeAuth } from "../mcp-auth-flow.ts";

/**
 * Storage is keyed by server name + exact server URL. Two servers named
 * "sentry" with different URLs (e.g. two repos with different Sentry projects)
 * must never see or overwrite each other's sign-in. Tests use only the in-memory,
 * size-limited and encrypted-file test stores, never the real OS keychain.
 */
const NAME = "sentry";
const A = "https://mcp.example.com/sentry/project-a";
const B = "https://mcp.example.com/sentry/project-b";

const ENV_KEYS = [
  "MCP_OAUTH_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_MCP_ADAPTER_TEST_AUTH_STORE",
  "PI_MCP_ADAPTER_DISABLE_AUTH_CACHE",
  "PI_MCP_ADAPTER_OAUTH_FILE_KEY",
  "PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY",
  "PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY",
  "PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL",
  "PI_MCP_ADAPTER_KEYRING_RECOVERY_NODE",
  "PI_MCP_ADAPTER_KEYRING_RECOVERY_HELPER",
  "PI_MCP_ADAPTER_FAKE_KEYRING_STORE",
] as const;

function v2Account(serverName: string, serverUrl: string): string {
  return `v2-sha256-${createHash("sha256").update(JSON.stringify([serverName, serverUrl])).digest("hex")}`;
}

/** Legacy v1 name-only account: the adapter must never read, write or delete it. */
function v1Account(serverName: string): string {
  return `sha256-${createHash("sha256").update(serverName).digest("hex")}`;
}

function entryFor(label: string, serverUrl: string): AuthEntry {
  return {
    tokens: { accessToken: `${label}-access`, refreshToken: `${label}-refresh` },
    clientInfo: { clientId: `${label}-client` },
    codeVerifier: `${label}-verifier`,
    oauthState: `${label}-state`,
    serverUrl,
  };
}

function useHarness(options: { cache?: boolean } = {}): { dir: () => string } {
  const saved: Record<string, string | undefined> = {};
  let dir: string;
  beforeEach(() => {
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    dir = mkdtempSync(join(tmpdir(), "pi-mcp-url-keyed-"));
    process.env.MCP_OAUTH_DIR = join(dir, "plaintext");
    process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = "memory";
    if (options.cache) delete process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE;
    else process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE = "1";
    resetTestAuthSecretStore();
  });
  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    resetTestAuthSecretStore();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir: () => dir };
}

function writePlaintext(serverName: string, value: unknown): { path: string; content: string } {
  const path = getAuthEntryFilePath(serverName);
  mkdirSync(dirname(path), { recursive: true });
  const content = JSON.stringify(value);
  writeFileSync(path, content, "utf-8");
  return { path, content };
}

const storedEntriesFor = (account: string) => getTestAuthSecretStoreEntries().filter(([stored]) => stored === account);

describe("URL-keyed OAuth storage: same-name servers with different URLs are independent", () => {
  for (const cache of [false, true]) {
    describe(`cache ${cache ? "enabled" : "disabled"}`, () => {
      useHarness({ cache });

      /** Entry B is seeded (and the exact expected result asserted) for the clear operations. */
      const without = (entry: AuthEntry, field: "tokens" | "codeVerifier" | "oauthState"): AuthEntry => {
        const copy = { ...entry };
        delete copy[field];
        return copy;
      };
      const seededB = entryFor("b", B);
      const syncWriters: [string, (url: string) => void, AuthEntry | undefined][] = [
        ["updateTokens", url => updateTokens(NAME, { accessToken: "b-new" }, url), undefined],
        ["updateClientInfo", url => updateClientInfo(NAME, { clientId: "b-new-client" }, url), undefined],
        ["updateCodeVerifier", url => updateCodeVerifier(NAME, "b-new-verifier", url), undefined],
        ["updateOAuthState", url => updateOAuthState(NAME, "b-new-state", url), undefined],
        ["saveAuthEntry", url => saveAuthEntry(NAME, { tokens: { accessToken: "b-new" } }, url), undefined],
        ["clearTokens", url => clearTokens(NAME, url), without(seededB, "tokens")],
        ["clearCodeVerifier", url => clearCodeVerifier(NAME, url), without(seededB, "codeVerifier")],
      ];
      const asyncWriters: [string, (url: string) => Promise<unknown>, AuthEntry | undefined][] = [
        ["updateTokensAsync", url => updateTokensAsync(NAME, { accessToken: "b-new" }, url), undefined],
        ["updateClientInfoAsync", url => updateClientInfoAsync(NAME, { clientId: "b-new-client" }, url), undefined],
        ["saveAuthEntryAsync", url => saveAuthEntryAsync(NAME, { tokens: { accessToken: "b-new" } }, url), undefined],
        ["saveAuthEntryIfAbsentAsync", url => saveAuthEntryIfAbsentAsync(NAME, { tokens: { accessToken: "b-new" } }, url), undefined],
        ["clearOAuthStateIfAsync", url => clearOAuthStateIfAsync(NAME, url, "b-state"), without(seededB, "oauthState")],
        ["clearCodeVerifierAsync", url => clearCodeVerifierAsync(NAME, url), without(seededB, "codeVerifier")],
      ];

      async function expectAIntact(): Promise<void> {
        const expected = entryFor("a", A);
        expect(getAuthEntry(NAME, A)).toEqual(expected);
        expect(getAuthForUrl(NAME, A)).toEqual(expected);
        await expect(getAuthForUrlAsync(NAME, A)).resolves.toEqual(expected);
        expect(inspectAuthForUrl(NAME, A)).toEqual({ status: "present", entry: expected });
        await expect(inspectAuthForUrlAsync(NAME, A)).resolves.toEqual({ status: "present", entry: expected });
      }

      it.each([...syncWriters])("%s for B leaves A intact", async (_label, write, expectedB) => {
        saveAuthEntry(NAME, entryFor("a", A), A);
        if (expectedB) saveAuthEntry(NAME, entryFor("b", B), B);
        const beforeB = getAuthEntry(NAME, B);
        write(B);
        await expectAIntact();
        expect(getAuthEntry(NAME, B)).not.toEqual(beforeB);
        expect(getAuthEntry(NAME, B)?.serverUrl).toBe(B);
        if (expectedB) expect(getAuthEntry(NAME, B)).toEqual(expectedB); // targeted field removed, rest of B intact
      });

      it.each([...asyncWriters])("%s for B leaves A intact", async (_label, write, expectedB) => {
        saveAuthEntry(NAME, entryFor("a", A), A);
        if (expectedB) saveAuthEntry(NAME, entryFor("b", B), B);
        await write(B);
        await expectAIntact();
        expect(getAuthEntry(NAME, B)?.serverUrl).toBe(B);
        if (expectedB) {
          expect(getAuthEntry(NAME, B)).toEqual(expectedB); // targeted field removed, rest of B intact
          expect(getAuthEntry(NAME, B)).not.toEqual(seededB);
        }
      });

      it("returns the correct entry for each URL from every reader", async () => {
        saveAuthEntry(NAME, entryFor("a", A), A);
        await saveAuthEntryAsync(NAME, entryFor("b", B), B);

        for (const [label, url] of [["a", A], ["b", B]] as const) {
          const expected = entryFor(label, url);
          expect(getAuthEntry(NAME, url)).toEqual(expected);
          expect(getAuthForUrl(NAME, url)).toEqual(expected);
          await expect(getAuthEntryAsync(NAME, url)).resolves.toEqual(expected);
          await expect(getAuthForUrlAsync(NAME, url)).resolves.toEqual(expected);
          expect(inspectAuthForUrl(NAME, url)).toEqual({ status: "present", entry: expected });
          await expect(inspectAuthForUrlAsync(NAME, url)).resolves.toEqual({ status: "present", entry: expected });
        }
        const accounts = getTestAuthSecretStoreEntries().map(([account]) => account).sort();
        expect(accounts).toEqual([v2Account(NAME, A), v2Account(NAME, B)].sort());
        // A third URL has nothing.
        expect(inspectAuthForUrl(NAME, "https://mcp.example.com/sentry/project-c")).toEqual({ status: "absent" });
      });

      const storedPayload = (url: string) => JSON.parse(storedEntriesFor(v2Account(NAME, url))[0]![1]) as AuthEntry;

      it("saveAuthEntryAsync snapshots the entry at enqueue when one object is reused for two URLs", async () => {
        const shared: AuthEntry = { tokens: { accessToken: "token-for-a" } };
        // An in-flight job for the same server keeps both saves queued, so they run after the caller mutated `shared`.
        const blocker = updateTokensAsync(NAME, { accessToken: "blocker" }, "https://mcp.example.com/sentry/blocker");
        const first = saveAuthEntryAsync(NAME, shared, A);
        shared.tokens!.accessToken = "token-for-b"; // reused and mutated while the first job is queued
        const second = saveAuthEntryAsync(NAME, shared, B);
        await Promise.all([blocker, first, second]);

        expect(storedPayload(A)).toEqual({ tokens: { accessToken: "token-for-a" }, serverUrl: A });
        expect(storedPayload(B)).toEqual({ tokens: { accessToken: "token-for-b" }, serverUrl: B });
        // Cache (when enabled) holds exactly what was written to storage, per URL.
        expect(getAuthEntry(NAME, A)).toEqual(storedPayload(A));
        expect(getAuthEntry(NAME, B)).toEqual(storedPayload(B));
        await expect(getAuthEntryAsync(NAME, A)).resolves.toEqual(storedPayload(A));
      });

      it("saveAuthEntryIfAbsentAsync snapshots the entry at enqueue when one object is reused for two URLs", async () => {
        const shared: AuthEntry = { tokens: { accessToken: "token-for-a" } };
        const blocker = updateTokensAsync(NAME, { accessToken: "blocker" }, "https://mcp.example.com/sentry/blocker");
        const first = saveAuthEntryIfAbsentAsync(NAME, shared, A);
        shared.tokens!.accessToken = "token-for-b";
        const second = saveAuthEntryIfAbsentAsync(NAME, shared, B);
        await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
        await blocker;

        expect(storedPayload(A)).toEqual({ tokens: { accessToken: "token-for-a" }, serverUrl: A });
        expect(storedPayload(B)).toEqual({ tokens: { accessToken: "token-for-b" }, serverUrl: B });
        expect(getAuthEntry(NAME, A)).toEqual(storedPayload(A));
        expect(getAuthEntry(NAME, B)).toEqual(storedPayload(B));
      });

      it("uses the exact URL string without canonicalization", () => {
        saveAuthEntry(NAME, { tokens: { accessToken: "plain" } }, A);
        expect(getAuthForUrl(NAME, `${A}/`)).toBeUndefined();
        expect(getAuthForUrl(NAME, A.toUpperCase())).toBeUndefined();
        expect(v2Account(NAME, A)).not.toBe(v2Account(NAME, `${A}/`));
      });
    });
  }
});

describe("URL-keyed OAuth storage: removal is scoped to one (name, URL)", () => {
  useHarness();

  beforeEach(async () => {
    saveAuthEntry(NAME, entryFor("a", A), A);
    saveAuthEntry(NAME, entryFor("b", B), B);
  });

  const expectOnlyBRemoved = () => {
    expect(getAuthEntry(NAME, B)).toBeUndefined();
    expect(getAuthEntry(NAME, A)).toEqual(entryFor("a", A));
    expect(getTestAuthSecretStoreEntries().map(([account]) => account)).toEqual([v2Account(NAME, A)]);
  };

  it("clearAllCredentials / removeAuthEntry", () => {
    clearAllCredentials(NAME, B);
    expectOnlyBRemoved();
    saveAuthEntry(NAME, entryFor("b", B), B);
    removeAuthEntry(NAME, B);
    expectOnlyBRemoved();
  });

  it("clearAllCredentialsAsync", async () => {
    await clearAllCredentialsAsync(NAME, B);
    expectOnlyBRemoved();
  });

  it("removeAuth (logout)", async () => {
    await removeAuth(NAME, B);
    expectOnlyBRemoved();
  });

  it("McpOAuthProvider invalidateCredentials('all')", async () => {
    const provider = new McpOAuthProvider(NAME, B, {}, { onRedirect: async () => {} });
    await provider.invalidateCredentials("all");
    expectOnlyBRemoved();
  });
});

describe("URL-keyed OAuth storage: legacy v1 name-only account is never touched", () => {
  useHarness();

  const v1Payload = () => JSON.stringify({ tokens: { accessToken: "v1-access", refreshToken: "v1-refresh" }, clientInfo: { clientId: "v1-client" }, serverUrl: A });

  beforeEach(() => {
    setTestAuthSecretStoreEntry(v1Account(NAME), v1Payload());
  });

  const expectV1Untouched = () => {
    expect(storedEntriesFor(v1Account(NAME))).toEqual([[v1Account(NAME), v1Payload()]]);
  };

  it("treats a matching-URL v1 entry as absent for every reader", async () => {
    expect(getAuthEntry(NAME, A)).toBeUndefined();
    expect(getAuthForUrl(NAME, A)).toBeUndefined();
    expect(inspectAuthForUrl(NAME, A)).toEqual({ status: "absent" });
    await expect(getAuthEntryAsync(NAME, A)).resolves.toBeUndefined();
    await expect(getAuthForUrlAsync(NAME, A)).resolves.toBeUndefined();
    await expect(inspectAuthForUrlAsync(NAME, A)).resolves.toEqual({ status: "absent" });
    expectV1Untouched();
    expect(getTestAuthSecretStoreEntries()).toHaveLength(1);
  });

  it("never modifies it on writes", async () => {
    updateTokens(NAME, { accessToken: "new-1" }, A);
    saveAuthEntry(NAME, { tokens: { accessToken: "new-2" } }, A);
    await updateTokensAsync(NAME, { accessToken: "new-3" }, A);
    await saveAuthEntryAsync(NAME, { tokens: { accessToken: "new-4" } }, A);
    expect(getAuthEntry(NAME, A)?.tokens?.accessToken).toBe("new-4");
    expect(getAuthEntry(NAME, A)?.clientInfo).toBeUndefined();
    expectV1Untouched();
  });

  it("never deletes it on logout", async () => {
    saveAuthEntry(NAME, entryFor("a", A), A);
    clearAllCredentials(NAME, A);
    saveAuthEntry(NAME, entryFor("a", A), A);
    await clearAllCredentialsAsync(NAME, A);
    saveAuthEntry(NAME, entryFor("a", A), A);
    await removeAuth(NAME, A);
    clearAllCredentials(NAME, A); // nothing to remove at the v2 account either
    expect(getTestAuthSecretStoreEntries()).toEqual([[v1Account(NAME), v1Payload()]]);
  });
});

describe("URL-keyed OAuth storage: legacy plaintext tokens.json (name-keyed)", () => {
  useHarness();

  it("imports a matching-URL entry on a migrating read and then deletes the file", () => {
    const { path } = writePlaintext(NAME, { tokens: { accessToken: "legacy" }, serverUrl: A });
    expect(getAuthEntry(NAME, A)?.tokens?.accessToken).toBe("legacy");
    expect(existsSync(path)).toBe(false);
    expect(getTestAuthSecretStoreEntries().map(([account]) => account)).toEqual([v2Account(NAME, A)]);
    expect(getAuthEntry(NAME, A)?.tokens?.accessToken).toBe("legacy");
  });

  it("imports a matching-URL entry on an async migrating read and then deletes the file", async () => {
    const { path } = writePlaintext(NAME, { tokens: { accessToken: "legacy" }, serverUrl: A });
    await expect(getAuthForUrlAsync(NAME, A)).resolves.toMatchObject({ tokens: { accessToken: "legacy" } });
    expect(existsSync(path)).toBe(false);
    expect(getTestAuthSecretStoreEntries().map(([account]) => account)).toEqual([v2Account(NAME, A)]);
  });

  it("does not import or delete a matching entry on status-only inspection", async () => {
    const { path, content } = writePlaintext(NAME, { tokens: { accessToken: "legacy" }, serverUrl: A });
    expect(inspectAuthForUrl(NAME, A).status).toBe("present");
    expect((await inspectAuthForUrlAsync(NAME, A)).status).toBe("present");
    expect(readFileSync(path, "utf-8")).toBe(content);
    expect(getTestAuthSecretStoreEntries()).toEqual([]);
  });

  it("deletes a matching plaintext file once a v2 entry already exists, but not on status-only reads", async () => {
    saveAuthEntry(NAME, { tokens: { accessToken: "secure" } }, A);
    const { path } = writePlaintext(NAME, { tokens: { accessToken: "legacy" }, serverUrl: A });
    inspectAuthForUrl(NAME, A);
    await inspectAuthForUrlAsync(NAME, A);
    expect(existsSync(path)).toBe(true);
    expect(getAuthEntry(NAME, A)?.tokens?.accessToken).toBe("secure");
    expect(existsSync(path)).toBe(false);
  });

  it("removes only the plaintext file, never a sibling file in its directory", () => {
    const { path } = writePlaintext(NAME, { tokens: { accessToken: "legacy" }, serverUrl: A });
    const sibling = join(dirname(path), "notes.txt");
    writeFileSync(sibling, "keep me", "utf-8");
    expect(getAuthEntry(NAME, A)?.tokens?.accessToken).toBe("legacy");
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(sibling, "utf-8")).toBe("keep me");

    // Logout path as well.
    writeFileSync(path, JSON.stringify({ tokens: { accessToken: "legacy" }, serverUrl: A }), "utf-8");
    clearAllCredentials(NAME, A);
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(sibling, "utf-8")).toBe("keep me");
  });

  it("removes the now-empty plaintext directory", () => {
    const { path } = writePlaintext(NAME, { tokens: { accessToken: "legacy" }, serverUrl: A });
    getAuthEntry(NAME, A);
    expect(existsSync(dirname(path))).toBe(false);
  });

  describe("plaintext attribution comes before shape validation", () => {
    const malformedTokens = { tokens: { refreshToken: "missing-access-token" } };

    it("a parseable file for another URL with malformed fields does not break reads or updates for this URL", async () => {
      const file = writePlaintext(NAME, { ...malformedTokens, serverUrl: B });
      expect(getAuthEntry(NAME, A)).toBeUndefined();
      expect(getAuthForUrl(NAME, A)).toBeUndefined();
      expect(inspectAuthForUrl(NAME, A)).toEqual({ status: "absent" });
      await expect(getAuthEntryAsync(NAME, A)).resolves.toBeUndefined();
      await expect(inspectAuthForUrlAsync(NAME, A)).resolves.toEqual({ status: "absent" });
      updateTokens(NAME, { accessToken: "sync" }, A);
      await updateTokensAsync(NAME, { accessToken: "async" }, A);
      await updateClientInfoAsync(NAME, { clientId: "client" }, A);
      expect(getAuthEntry(NAME, A)?.tokens?.accessToken).toBe("async");
      clearAllCredentials(NAME, A);
      await clearAllCredentialsAsync(NAME, A);
      expect(readFileSync(file.path, "utf-8")).toBe(file.content);
    });

    it.each([
      ["clearAllCredentials", async () => clearAllCredentials(NAME, A)],
      ["clearAllCredentialsAsync", async () => clearAllCredentialsAsync(NAME, A)],
      ["removeAuth", async () => removeAuth(NAME, A)],
    ])("a parseable file for this URL with malformed fields is removed by %s", async (_label, logout) => {
      const file = writePlaintext(NAME, { ...malformedTokens, serverUrl: A });
      await logout();
      expect(existsSync(file.path)).toBe(false);
    });

    it("a parseable file for this URL with malformed fields still fails closed on migrating reads", async () => {
      const file = writePlaintext(NAME, { ...malformedTokens, serverUrl: A });
      expect(() => getAuthEntry(NAME, A)).toThrow(/invalid credential shape/);
      await expect(getAuthEntryAsync(NAME, A)).rejects.toThrow(/invalid credential shape/);
      expect(readFileSync(file.path, "utf-8")).toBe(file.content);
      expect(getTestAuthSecretStoreEntries()).toEqual([]);
    });
  });

  it("clearOAuthStateIfAsync never promotes a matching plaintext-only entry into v2", async () => {
    const { path, content } = writePlaintext(NAME, { tokens: { accessToken: "legacy" }, oauthState: "expected", serverUrl: A });
    await clearOAuthStateIfAsync(NAME, A, "expected");
    expect(getTestAuthSecretStoreEntries()).toEqual([]);
    expect(readFileSync(path, "utf-8")).toBe(content);
  });

  it("removes a matching plaintext file on logout even without a secure entry", async () => {
    const first = writePlaintext(NAME, { tokens: { accessToken: "legacy" }, serverUrl: A });
    clearAllCredentials(NAME, A);
    expect(existsSync(first.path)).toBe(false);
    writePlaintext(NAME, { tokens: { accessToken: "legacy" }, serverUrl: A });
    await clearAllCredentialsAsync(NAME, A);
    expect(existsSync(first.path)).toBe(false);
  });

  describe.each([
    ["a different serverUrl", { tokens: { accessToken: "other" }, serverUrl: B }],
    ["no serverUrl", { tokens: { accessToken: "url-less" } }],
  ])("an entry with %s", (_label, legacy) => {
    const setup = () => writePlaintext(NAME, legacy);
    const untouched = (file: { path: string; content: string }) => {
      expect(existsSync(file.path)).toBe(true);
      expect(readFileSync(file.path, "utf-8")).toBe(file.content);
    };

    it("is untouched by sync and async status inspection", async () => {
      const file = setup();
      expect(inspectAuthForUrl(NAME, A)).toEqual({ status: "absent" });
      await expect(inspectAuthForUrlAsync(NAME, A)).resolves.toEqual({ status: "absent" });
      untouched(file);
      expect(getTestAuthSecretStoreEntries()).toEqual([]);
    });

    it("is untouched by ordinary sync and async reads, with or without a v2 entry", async () => {
      const file = setup();
      expect(getAuthEntry(NAME, A)).toBeUndefined();
      expect(getAuthForUrl(NAME, A)).toBeUndefined();
      await expect(getAuthEntryAsync(NAME, A)).resolves.toBeUndefined();
      await expect(getAuthForUrlAsync(NAME, A)).resolves.toBeUndefined();
      untouched(file);
      expect(getTestAuthSecretStoreEntries()).toEqual([]);

      saveAuthEntry(NAME, { tokens: { accessToken: "secure" } }, A);
      expect(getAuthEntry(NAME, A)?.tokens?.accessToken).toBe("secure"); // secure-store hit path
      await expect(getAuthEntryAsync(NAME, A)).resolves.toMatchObject({ tokens: { accessToken: "secure" } });
      untouched(file);
    });

    it("is untouched by sync and async saves and updates", async () => {
      const file = setup();
      saveAuthEntry(NAME, { tokens: { accessToken: "s1" } }, A);
      updateTokens(NAME, { accessToken: "s2" }, A);
      await saveAuthEntryAsync(NAME, { tokens: { accessToken: "s3" } }, A);
      await updateTokensAsync(NAME, { accessToken: "s4" }, A);
      await saveAuthEntryIfAbsentAsync(NAME, { tokens: { accessToken: "s5" } }, (legacy as { serverUrl?: string }).serverUrl === B ? "https://c.example.com/x" : B);
      untouched(file);
    });

    it("is untouched by sync, async and provider logout", async () => {
      const file = setup();
      clearAllCredentials(NAME, A);
      await clearAllCredentialsAsync(NAME, A);
      await removeAuth(NAME, A);
      await new McpOAuthProvider(NAME, A, {}, { onRedirect: async () => {} }).invalidateCredentials("all");
      untouched(file);
    });
  });
});

describe("URL-keyed OAuth storage: cache", () => {
  useHarness({ cache: true });

  it("caches entries and cached absence per URL", async () => {
    saveAuthEntry(NAME, entryFor("a", A), A);
    resetAuthEntryCache();
    const reads = () => getTestAuthSecretStoreReadCount();

    const start = reads();
    expect(getAuthEntry(NAME, A)).toEqual(entryFor("a", A));
    expect(getAuthEntry(NAME, B)).toBeUndefined();
    expect(reads() - start).toBe(2);
    expect(getAuthEntry(NAME, A)).toEqual(entryFor("a", A));
    expect(getAuthEntry(NAME, B)).toBeUndefined();
    await expect(getAuthEntryAsync(NAME, A)).resolves.toEqual(entryFor("a", A));
    await expect(getAuthEntryAsync(NAME, B)).resolves.toBeUndefined();
    expect(reads() - start).toBe(2); // sync and async cache hits, one entry per URL
  });

  it("name-wide invalidation evicts every URL, including cached absence", () => {
    saveAuthEntry(NAME, entryFor("a", A), A);
    resetAuthEntryCache();
    expect(getAuthEntry(NAME, A)).toEqual(entryFor("a", A));
    expect(getAuthEntry(NAME, B)).toBeUndefined(); // cached absence

    // Another process signs in to both URLs behind the cache's back.
    setTestAuthSecretStoreEntry(v2Account(NAME, A), JSON.stringify(entryFor("a2", A)));
    setTestAuthSecretStoreEntry(v2Account(NAME, B), JSON.stringify(entryFor("b2", B)));
    expect(getAuthEntry(NAME, A)).toEqual(entryFor("a", A)); // still served from cache
    expect(getAuthEntry(NAME, B)).toBeUndefined();

    invalidateAuthEntryCache(NAME);
    expect(getAuthEntry(NAME, A)).toEqual(entryFor("a2", A));
    expect(getAuthEntry(NAME, B)).toEqual(entryFor("b2", B));
  });

  it("name-wide invalidation leaves other server names cached", () => {
    saveAuthEntry(NAME, entryFor("a", A), A);
    saveAuthEntry("other", entryFor("o", A), A);
    resetAuthEntryCache();
    getAuthEntry(NAME, A);
    getAuthEntry("other", A);
    const before = getTestAuthSecretStoreReadCount();
    invalidateAuthEntryCache(NAME);
    getAuthEntry("other", A);
    expect(getTestAuthSecretStoreReadCount()).toBe(before);
    getAuthEntry(NAME, A);
    expect(getTestAuthSecretStoreReadCount()).toBe(before + 1);
  });

  it("never serves another URL's cached entry when the server's URL changes in-process", async () => {
    saveAuthEntry(NAME, entryFor("a", A), A);
    expect(getAuthEntry(NAME, A)).toEqual(entryFor("a", A)); // cached
    expect(getAuthEntry(NAME, B)).toBeUndefined();
    expect(getAuthForUrl(NAME, B)).toBeUndefined();
    await expect(getAuthEntryAsync(NAME, B)).resolves.toBeUndefined();
    await expect(getAuthForUrlAsync(NAME, B)).resolves.toBeUndefined();
    expect(inspectAuthForUrl(NAME, B)).toEqual({ status: "absent" });
    // ... and a write for B does not publish over A's cached entry.
    updateTokens(NAME, { accessToken: "b" }, B);
    expect(getAuthEntry(NAME, A)).toEqual(entryFor("a", A));
    expect(getAuthEntry(NAME, B)?.tokens?.accessToken).toBe("b");
  });

  it("removal evicts the cached entry (and sibling URLs conservatively) without losing stored data", async () => {
    saveAuthEntry(NAME, entryFor("a", A), A);
    saveAuthEntry(NAME, entryFor("b", B), B);
    getAuthEntry(NAME, A);
    getAuthEntry(NAME, B);
    await clearAllCredentialsAsync(NAME, B);
    expect(getAuthEntry(NAME, B)).toBeUndefined();
    expect(getAuthEntry(NAME, A)).toEqual(entryFor("a", A));
    removeAuthEntry(NAME, A);
    expect(getAuthEntry(NAME, A)).toBeUndefined();
  });
});

describe("URL-keyed OAuth storage: encrypted-file backend", () => {
  const key = Buffer.alloc(32, 7).toString("base64");
  const rotatedKey = Buffer.alloc(32, 8).toString("base64");
  const harness = useHarness();
  let options: ReturnType<typeof getAuthStorageOptions>;

  beforeEach(() => {
    process.env.PI_CODING_AGENT_DIR = join(harness.dir(), "agent");
    process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY = key;
    process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = "unavailable"; // the OS store must never be reached
    options = getAuthStorageOptions(undefined, process.cwd(), "encrypted-file");
  });

  const filePath = (account: string) => join(harness.dir(), "agent", "mcp-oauth-encrypted", account, "credentials.json");

  it("keeps two URLs for one name side by side", async () => {
    saveAuthEntry(NAME, entryFor("a", A), A, options);
    await saveAuthEntryAsync(NAME, entryFor("b", B), B, options);

    expect(existsSync(filePath(v2Account(NAME, A)))).toBe(true);
    expect(existsSync(filePath(v2Account(NAME, B)))).toBe(true);
    expect(getAuthEntry(NAME, A, options)).toEqual(entryFor("a", A));
    expect(getAuthEntry(NAME, B, options)).toEqual(entryFor("b", B));
    await expect(getAuthEntryAsync(NAME, A, options)).resolves.toEqual(entryFor("a", A));
    await expect(getAuthEntryAsync(NAME, B, options)).resolves.toEqual(entryFor("b", B));

    await clearAllCredentialsAsync(NAME, B, options);
    expect(existsSync(filePath(v2Account(NAME, B)))).toBe(false);
    expect(getAuthEntry(NAME, A, options)).toEqual(entryFor("a", A));
  });

  it("ignores (never reads, writes or deletes) a v1 name-only encrypted file", async () => {
    const v1Path = filePath(v1Account(NAME));
    mkdirSync(dirname(v1Path), { recursive: true, mode: 0o700 });
    writeFileSync(v1Path, "not a valid envelope: reading it would throw", { mode: 0o600 });
    chmodSync(v1Path, 0o600);

    expect(getAuthEntry(NAME, A, options)).toBeUndefined();
    expect(inspectAuthForUrl(NAME, A, options)).toEqual({ status: "absent" });
    await expect(getAuthEntryAsync(NAME, A, options)).resolves.toBeUndefined();
    saveAuthEntry(NAME, entryFor("a", A), A, options);
    clearAllCredentials(NAME, A, options);
    await clearAllCredentialsAsync(NAME, A, options);

    expect(readFileSync(v1Path, "utf8")).toBe("not a valid envelope: reading it would throw");
  });

  it("evicts every URL for the name across key generations on removal", () => {
    delete process.env.PI_MCP_ADAPTER_DISABLE_AUTH_CACHE;
    saveAuthEntry(NAME, entryFor("a", A), A, options);
    saveAuthEntry(NAME, entryFor("b", B), B, options);
    expect(getAuthEntry(NAME, B, options)).toEqual(entryFor("b", B)); // cached under the first key
    rmSync(dirname(filePath(v2Account(NAME, B))), { recursive: true });

    process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY = rotatedKey;
    clearAllCredentials(NAME, A, options);

    process.env.PI_MCP_ADAPTER_OAUTH_FILE_KEY = key;
    expect(getAuthEntry(NAME, B, options)).toBeUndefined();
  });
});

describe("URL-keyed OAuth storage: chunked payloads", () => {
  useHarness();

  beforeEach(() => {
    process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = "sizelimited";
  });

  it("round-trips under the v2 account and removes only its own chunks", async () => {
    const big = (label: string) => ({ tokens: { accessToken: label.repeat(5000) } });
    saveAuthEntry(NAME, big("a"), A);
    await saveAuthEntryAsync(NAME, big("b"), B);

    const accounts = getTestAuthSecretStoreEntries().map(([account]) => account);
    const rootA = v2Account(NAME, A);
    const rootB = v2Account(NAME, B);
    expect(accounts).toContain(rootA);
    expect(accounts).toContain(rootB);
    expect(accounts.filter(account => account.startsWith(`${rootA}.chunk.`)).length).toBeGreaterThan(1);
    expect(accounts.filter(account => account.startsWith(`${rootB}.chunk.`)).length).toBeGreaterThan(1);
    expect(accounts.every(account => account.startsWith(rootA) || account.startsWith(rootB))).toBe(true);
    expect(accounts.some(account => account.startsWith(v1Account(NAME)))).toBe(false);

    expect(getAuthEntry(NAME, A)?.tokens?.accessToken).toBe("a".repeat(5000));
    await expect(getAuthEntryAsync(NAME, B)).resolves.toMatchObject({ tokens: { accessToken: "b".repeat(5000) } });

    await clearAllCredentialsAsync(NAME, A);
    const remaining = getTestAuthSecretStoreEntries().map(([account]) => account);
    expect(remaining.length).toBeGreaterThan(0);
    expect(remaining.every(account => account.startsWith(rootB))).toBe(true);
    expect(getAuthEntry(NAME, B)?.tokens?.accessToken).toBe("b".repeat(5000));
    clearAllCredentials(NAME, B);
    expect(getTestAuthSecretStoreEntries()).toEqual([]);
  });
});

describe("URL-keyed OAuth storage: Linux keyctl recovery", () => {
  const harness = useHarness();

  it("forwards the v2 account (and its chunk accounts) to the recovery helper", { timeout: 30_000 }, async () => {
    const keyctl = join(harness.dir(), "keyctl");
    const helper = join(harness.dir(), "helper.cjs");
    const storePath = join(harness.dir(), "store.json");
    const requestLog = join(harness.dir(), "requests.json");
    writeFileSync(keyctl, `#!/usr/bin/env bash\nset -euo pipefail\nif [ "$1" != "session" ] || [ "$2" != "-" ]; then exit 64; fi\nshift 2\nexec "$@"\n`, { mode: 0o755 });
    writeFileSync(helper, `const { existsSync, readFileSync, writeFileSync } = require('node:fs');
const input = JSON.parse(readFileSync(0, 'utf8'));
const read = (path, fallback) => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback;
const store = read(process.env.PI_MCP_ADAPTER_FAKE_KEYRING_STORE, {});
const log = read(${JSON.stringify(requestLog)}, []);
log.push([input.operation, input.account]);
writeFileSync(${JSON.stringify(requestLog)}, JSON.stringify(log));
if (input.operation === 'read') {
  const value = store[input.account];
  process.stdout.write(JSON.stringify(value === undefined ? { ok: true, found: false } : { ok: true, found: true, value }) + '\\n');
} else {
  if (input.operation === 'write') store[input.account] = input.payload;
  else delete store[input.account];
  writeFileSync(process.env.PI_MCP_ADAPTER_FAKE_KEYRING_STORE, JSON.stringify(store));
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n');
}
`);
    process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = "keyrevoked";
    process.env.PI_MCP_ADAPTER_TEST_LINUX_KEYRING_RECOVERY = "1";
    delete process.env.PI_MCP_ADAPTER_DISABLE_KEYRING_RECOVERY;
    process.env.PI_MCP_ADAPTER_KEYRING_RECOVERY_KEYCTL = keyctl;
    process.env.PI_MCP_ADAPTER_KEYRING_RECOVERY_NODE = process.execPath;
    process.env.PI_MCP_ADAPTER_KEYRING_RECOVERY_HELPER = helper;
    process.env.PI_MCP_ADAPTER_FAKE_KEYRING_STORE = storePath;

    // Sync path.
    saveAuthEntry(NAME, { tokens: { accessToken: "sync-token" } }, A);
    expect(Object.keys(JSON.parse(readFileSync(storePath, "utf8")))).toEqual([v2Account(NAME, A)]);
    expect(getAuthEntry(NAME, A)?.tokens?.accessToken).toBe("sync-token");
    expect(getAuthEntry(NAME, B)).toBeUndefined();
    clearAllCredentials(NAME, A);
    expect(JSON.parse(readFileSync(storePath, "utf8"))).toEqual({});

    // Async path (one whole-operation job, per-primitive recovery).
    await saveAuthEntryAsync(NAME, { tokens: { accessToken: "async-token" } }, B);
    expect(Object.keys(JSON.parse(readFileSync(storePath, "utf8")))).toEqual([v2Account(NAME, B)]);
    await expect(getAuthEntryAsync(NAME, B)).resolves.toMatchObject({ tokens: { accessToken: "async-token" } });
    await clearAllCredentialsAsync(NAME, B);
    expect(JSON.parse(readFileSync(storePath, "utf8"))).toEqual({});

    const forwarded = new Set((JSON.parse(readFileSync(requestLog, "utf8")) as [string, string][]).map(([, account]) => account));
    expect([...forwarded].sort()).toEqual([v2Account(NAME, A), v2Account(NAME, B)].sort());
  });
});
