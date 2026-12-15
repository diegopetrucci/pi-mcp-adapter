/**
 * Tests for mcp-auth.ts - Auth storage module
 */

import { describe, it, before, after } from "node:test"
import assert from "node:assert"
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from "fs"
import { dirname, join } from "path"
import { tmpdir } from "os"
import { createHash, randomBytes } from "crypto"

// Set up isolated temp directory for tests
const TEST_DIR = join(tmpdir(), `mcp-oauth-test-${randomBytes(4).toString('hex')}`)
process.env.MCP_OAUTH_DIR = TEST_DIR

import {
  getAuthEntry,
  getAuthEntryFilePath,
  getAuthForUrl,
  saveAuthEntry,
  removeAuthEntry,
  updateTokens,
  updateClientInfo,
  updateCodeVerifier,
  clearCodeVerifier,
  updateOAuthState,
  getOAuthState,
  clearOAuthState,
  isTokenExpired,
  hasStoredTokens,
  clearAllCredentials,
  clearClientInfo,
  clearTokens,
  resetTestAuthSecretStore,
  getTestAuthSecretStoreEntries,
  setTestAuthSecretStoreEntry,
  loadTestKeyringEntryClass,
  type AuthEntry,
} from "./mcp-auth.ts"

/** The legacy v1 name-only secure-store account; new code must never touch it. */
function legacyV1Account(serverName: string): string {
  return `sha256-${createHash("sha256").update(serverName, "utf8").digest("hex")}`
}

describe("mcp-auth", () => {
  before(() => {
    // Ensure clean state
    try {
      if (existsSync(TEST_DIR)) {
        rmSync(TEST_DIR, { recursive: true, force: true })
      }
      mkdirSync(TEST_DIR, { recursive: true })
    } catch {
      // Ignore cleanup errors
    }
  })

  after(() => {
    // Clean up temp directory
    try {
      if (existsSync(TEST_DIR)) {
        rmSync(TEST_DIR, { recursive: true, force: true })
      }
    } catch {
      // Ignore cleanup errors
    }
  })


  describe("keyring native binding fallback", () => {
    class FakeEntry {
      constructor(readonly service: string, readonly account: string) {}
      getPassword(): string | null { return null }
      setPassword(): void {}
      deleteCredential(): boolean { return true }
    }

    it("loads the native binding by absolute path when the package loader fails", () => {
      const loaderError = new Error("package loader failed")
      const nativePath = "/tmp/keyring-darwin-arm64/keyring.darwin-arm64.node"
      const required: string[] = []
      const requireStub = Object.assign((id: string) => {
        required.push(id)
        if (id === "@napi-rs/keyring") throw loaderError
        if (id === nativePath) return { Entry: FakeEntry }
        throw new Error(`unexpected require: ${id}`)
      }, {
        resolve(id: string) {
          assert.strictEqual(id, "@napi-rs/keyring-darwin-arm64/package.json")
          return "/tmp/keyring-darwin-arm64/package.json"
        },
      })

      const Entry = loadTestKeyringEntryClass(requireStub, "darwin", "arm64")

      assert.strictEqual(Entry, FakeEntry)
      assert.deepStrictEqual(required, ["@napi-rs/keyring", nativePath])
    })

    it("tries the Linux musl package when the gnu package is unavailable", () => {
      const loaderError = new Error("package loader failed")
      const nativePath = "/tmp/keyring-linux-x64-musl/keyring.linux-x64-musl.node"
      const resolved: string[] = []
      const requireStub = Object.assign((id: string) => {
        if (id === "@napi-rs/keyring") throw loaderError
        if (id === nativePath) return { Entry: FakeEntry }
        throw new Error(`unexpected require: ${id}`)
      }, {
        resolve(id: string) {
          resolved.push(id)
          if (id === "@napi-rs/keyring-linux-x64-musl/package.json") return "/tmp/keyring-linux-x64-musl/package.json"
          throw new Error(`missing package: ${id}`)
        },
      })

      const Entry = loadTestKeyringEntryClass(requireStub, "linux", "x64")

      assert.strictEqual(Entry, FakeEntry)
      assert.deepStrictEqual(resolved, [
        "@napi-rs/keyring-linux-x64-gnu/package.json",
        "@napi-rs/keyring-linux-x64-musl/package.json",
      ])
    })

    it("keeps the original loader error in the cause chain when fallback fails", () => {
      const loaderError = new Error("package loader failed")
      const fallbackError = new Error("native binding failed")
      const requireStub = Object.assign((id: string) => {
        if (id === "@napi-rs/keyring") throw loaderError
        throw fallbackError
      }, {
        resolve() { return "/tmp/keyring-darwin-arm64/package.json" },
      })

      assert.throws(() => loadTestKeyringEntryClass(requireStub, "darwin", "arm64"), (error) => {
        assert(error instanceof Error)
        assert.match(error.message, /absolute-path native binding fallback also failed: native binding failed/)
        let current: unknown = error
        while (current && typeof current === "object") {
          if (current === loaderError) return true
          current = (current as { cause?: unknown }).cause
        }
        assert.fail("original loader error was not preserved in the cause chain")
      })
    })
  })

  describe("getAuthEntry", () => {
    it("should return undefined for non-existent entry", () => {
      const entry = getAuthEntry("non-existent", "https://api.example.com")
      assert.strictEqual(entry, undefined)
    })

    it("should import legacy plaintext entries and remove the file", () => {
      const filePath = getAuthEntryFilePath("legacy-import")
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, JSON.stringify({
        tokens: { accessToken: "legacy-token" },
        serverUrl: "https://api.example.com",
      }), "utf-8")

      const entry = getAuthEntry("legacy-import", "https://api.example.com")
      assert.strictEqual(entry?.tokens?.accessToken, "legacy-token")
      assert.strictEqual(existsSync(filePath), false)
      assert.strictEqual(getAuthEntry("legacy-import", "https://api.example.com")?.tokens?.accessToken, "legacy-token")
    })

    it("should reject malformed legacy plaintext entries", () => {
      const filePath = getAuthEntryFilePath("legacy-invalid")
      mkdirSync(dirname(filePath), { recursive: true })
      // Matching URL + invalid credential shape: fail closed.
      writeFileSync(filePath, JSON.stringify({
        tokens: { refreshToken: "missing-access-token" },
        serverUrl: "https://api.example.com",
      }), "utf-8")

      assert.throws(
        () => getAuthEntry("legacy-invalid", "https://api.example.com"),
        /Failed to parse OAuth credentials.*invalid credential shape/,
      )
      assert.strictEqual(existsSync(filePath), true)
    })

    it("should reject unparseable legacy plaintext files", () => {
      const filePath = getAuthEntryFilePath("legacy-unparseable")
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, "{ not json", "utf-8")

      assert.throws(
        () => getAuthEntry("legacy-unparseable", "https://api.example.com"),
        /Failed to parse OAuth credentials/,
      )
      assert.strictEqual(existsSync(filePath), true)
    })

    it("should fail closed when the secure credential store is unavailable", () => {
      const previous = process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE
      process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = "unavailable"
      resetTestAuthSecretStore()
      try {
        assert.throws(
          () => getAuthEntry("secure-store-unavailable", "https://api.example.com"),
          /Failed to read OAuth credentials.*OS secure credential store/,
        )
      } finally {
        if (previous === undefined) {
          delete process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE
        } else {
          process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = previous
        }
      }
    })
  })

  describe("saveAuthEntry / getAuthEntry", () => {
    it("should save and retrieve an auth entry", () => {
      const entry: AuthEntry = {
        tokens: {
          accessToken: "test-token",
          refreshToken: "refresh-token",
          expiresAt: 1234567890,
          scope: "read write",
        },
        serverUrl: "https://api.example.com",
      }

      saveAuthEntry("test-server", entry, "https://api.example.com")
      const retrieved = getAuthEntry("test-server", "https://api.example.com")

      assert.deepStrictEqual(retrieved, entry)
    })

    it("should update existing entries", () => {
      const entry1: AuthEntry = {
        tokens: { accessToken: "token1" },
        serverUrl: "https://api.example.com",
      }
      const entry2: AuthEntry = {
        tokens: { accessToken: "token2" },
        serverUrl: "https://api.example.com",
      }

      saveAuthEntry("test-server", entry1, "https://api.example.com")
      saveAuthEntry("test-server", entry2, "https://api.example.com")
      const retrieved = getAuthEntry("test-server", "https://api.example.com")

      assert.strictEqual(retrieved?.tokens?.accessToken, "token2")
    })
  })

  describe("getAuthForUrl", () => {
    it("should return entry when URL matches", () => {
      const entry: AuthEntry = {
        tokens: { accessToken: "test-token" },
        serverUrl: "https://api.example.com",
      }

      saveAuthEntry("test-server", entry, "https://api.example.com")
      const retrieved = getAuthForUrl("test-server", "https://api.example.com")

      assert.deepStrictEqual(retrieved, entry)
    })

    it("should return undefined when URL doesn't match", () => {
      const entry: AuthEntry = {
        tokens: { accessToken: "test-token" },
        serverUrl: "https://api.example.com",
      }

      saveAuthEntry("test-server", entry, "https://api.example.com")
      const retrieved = getAuthForUrl("test-server", "https://different.com")

      assert.strictEqual(retrieved, undefined)
    })

    it("should return undefined for legacy entries without a stored serverUrl", () => {
      // Legacy plaintext tokens.json from an old version: no serverUrl, so it cannot be attributed to this URL.
      const filePath = getAuthEntryFilePath("legacy-no-url")
      mkdirSync(dirname(filePath), { recursive: true })
      const plaintext = JSON.stringify({ tokens: { accessToken: "test-token" } })
      writeFileSync(filePath, plaintext, "utf-8")
      // Legacy v1 name-only secure entry (even one recording the requested URL) is never read.
      const v1Account = legacyV1Account("legacy-no-url")
      const v1Payload = JSON.stringify({ tokens: { accessToken: "v1-token" }, serverUrl: "https://api.example.com" })
      setTestAuthSecretStoreEntry(v1Account, v1Payload)

      assert.strictEqual(getAuthForUrl("legacy-no-url", "https://api.example.com"), undefined)
      assert.strictEqual(existsSync(filePath), true)
      assert.strictEqual(readFileSync(filePath, "utf-8"), plaintext)
      assert.deepStrictEqual(
        getTestAuthSecretStoreEntries().filter(([account]) => account === v1Account),
        [[v1Account, v1Payload]],
      )
    })
  })

  describe("removeAuthEntry", () => {
    it("should remove an entry", () => {
      const entry: AuthEntry = {
        tokens: { accessToken: "test-token" },
      }

      saveAuthEntry("test-server", entry, "https://api.example.com")
      removeAuthEntry("test-server", "https://api.example.com")
      const retrieved = getAuthEntry("test-server", "https://api.example.com")

      assert.strictEqual(retrieved, undefined)
    })
  })

  describe("updateTokens", () => {
    it("should update tokens for a server", () => {
      updateTokens("test-server", {
        accessToken: "new-token",
        refreshToken: "new-refresh",
        expiresAt: 1234567890,
        scope: "read",
      }, "https://api.example.com")

      const entry = getAuthEntry("test-server", "https://api.example.com")
      assert.strictEqual(entry?.tokens?.accessToken, "new-token")
    })

    it("should preserve existing client info", () => {
      updateClientInfo("test-server", { clientId: "client-123" }, "https://api.example.com")
      updateTokens("test-server", { accessToken: "token" }, "https://api.example.com")

      const entry = getAuthEntry("test-server", "https://api.example.com")
      assert.strictEqual(entry?.clientInfo?.clientId, "client-123")
      assert.strictEqual(entry?.tokens?.accessToken, "token")
    })

    it("should keep each server URL's credentials independent when tokens are saved for another URL", () => {
      saveAuthEntry("token-url-change", {
        tokens: { accessToken: "old-token", refreshToken: "old-refresh" },
        clientInfo: { clientId: "old-client" },
        codeVerifier: "old-verifier",
        oauthState: "old-state",
        serverUrl: "https://old.example.com/mcp",
      }, "https://old.example.com/mcp")

      updateTokens("token-url-change", { accessToken: "new-token" }, "https://new.example.com/mcp")

      const oldEntry = getAuthForUrl("token-url-change", "https://old.example.com/mcp")
      assert.strictEqual(oldEntry?.tokens?.accessToken, "old-token")
      assert.strictEqual(oldEntry?.clientInfo?.clientId, "old-client")
      assert.strictEqual(oldEntry?.codeVerifier, "old-verifier")
      assert.strictEqual(oldEntry?.oauthState, "old-state")
      const newEntry = getAuthForUrl("token-url-change", "https://new.example.com/mcp")
      assert.strictEqual(newEntry?.tokens?.accessToken, "new-token")
      assert.strictEqual(newEntry?.clientInfo, undefined)
      assert.strictEqual(newEntry?.codeVerifier, undefined)
      assert.strictEqual(newEntry?.oauthState, undefined)
    })

    it("should not carry legacy entries without a stored serverUrl into a URL-keyed entry", () => {
      // Legacy plaintext (no serverUrl) and a legacy v1 secure entry both hold URL-bound state.
      const filePath = getAuthEntryFilePath("token-legacy-url-change")
      mkdirSync(dirname(filePath), { recursive: true })
      const plaintext = JSON.stringify({ tokens: { accessToken: "old-token" }, clientInfo: { clientId: "old-client" } })
      writeFileSync(filePath, plaintext, "utf-8")
      const v1Account = legacyV1Account("token-legacy-url-change")
      const v1Payload = JSON.stringify({ tokens: { accessToken: "v1-token" }, codeVerifier: "old-verifier", oauthState: "old-state" })
      setTestAuthSecretStoreEntry(v1Account, v1Payload)

      updateTokens("token-legacy-url-change", { accessToken: "new-token" }, "https://new.example.com/mcp")

      const newEntry = getAuthForUrl("token-legacy-url-change", "https://new.example.com/mcp")
      assert.strictEqual(newEntry?.tokens?.accessToken, "new-token")
      assert.strictEqual(newEntry?.clientInfo, undefined)
      assert.strictEqual(newEntry?.codeVerifier, undefined)
      assert.strictEqual(newEntry?.oauthState, undefined)
      assert.strictEqual(readFileSync(filePath, "utf-8"), plaintext)
      assert.deepStrictEqual(
        getTestAuthSecretStoreEntries().filter(([account]) => account === v1Account),
        [[v1Account, v1Payload]],
      )
    })
  })

  describe("updateClientInfo", () => {
    it("should update client info for a server", () => {
      updateClientInfo("test-server", {
        clientId: "client-123",
        clientSecret: "secret",
        clientIdIssuedAt: 1234567890,
        clientSecretExpiresAt: 1234567999,
      }, "https://api.example.com")

      const entry = getAuthEntry("test-server", "https://api.example.com")
      assert.strictEqual(entry?.clientInfo?.clientId, "client-123")
      assert.strictEqual(entry?.clientInfo?.clientSecret, "secret")
    })

    it("should keep each server URL's credentials independent when client info is saved for another URL", () => {
      saveAuthEntry("url-change", {
        tokens: { accessToken: "old-token", refreshToken: "old-refresh" },
        clientInfo: { clientId: "old-client" },
        codeVerifier: "old-verifier",
        oauthState: "old-state",
        serverUrl: "https://old.example.com/mcp",
      }, "https://old.example.com/mcp")

      updateClientInfo("url-change", { clientId: "new-client" }, "https://new.example.com/mcp")

      const oldEntry = getAuthForUrl("url-change", "https://old.example.com/mcp")
      assert.strictEqual(oldEntry?.tokens?.accessToken, "old-token")
      assert.strictEqual(oldEntry?.clientInfo?.clientId, "old-client")
      assert.strictEqual(oldEntry?.codeVerifier, "old-verifier")
      assert.strictEqual(oldEntry?.oauthState, "old-state")
      const newEntry = getAuthForUrl("url-change", "https://new.example.com/mcp")
      assert.strictEqual(newEntry?.clientInfo?.clientId, "new-client")
      assert.strictEqual(newEntry?.tokens, undefined)
      assert.strictEqual(newEntry?.codeVerifier, undefined)
      assert.strictEqual(newEntry?.oauthState, undefined)
    })

    it("should not carry legacy entries without a stored serverUrl into URL-keyed client info", () => {
      const filePath = getAuthEntryFilePath("legacy-url-change")
      mkdirSync(dirname(filePath), { recursive: true })
      const plaintext = JSON.stringify({
        tokens: { accessToken: "old-token", refreshToken: "old-refresh" },
        clientInfo: { clientId: "old-client" },
        codeVerifier: "old-verifier",
        oauthState: "old-state",
      })
      writeFileSync(filePath, plaintext, "utf-8")
      const v1Account = legacyV1Account("legacy-url-change")
      const v1Payload = JSON.stringify({ tokens: { accessToken: "v1-token" }, serverUrl: "https://new.example.com/mcp" })
      setTestAuthSecretStoreEntry(v1Account, v1Payload)

      updateClientInfo("legacy-url-change", { clientId: "new-client" }, "https://new.example.com/mcp")

      const newEntry = getAuthForUrl("legacy-url-change", "https://new.example.com/mcp")
      assert.strictEqual(newEntry?.clientInfo?.clientId, "new-client")
      assert.strictEqual(newEntry?.tokens, undefined)
      assert.strictEqual(newEntry?.codeVerifier, undefined)
      assert.strictEqual(newEntry?.oauthState, undefined)
      assert.strictEqual(readFileSync(filePath, "utf-8"), plaintext)
      assert.deepStrictEqual(
        getTestAuthSecretStoreEntries().filter(([account]) => account === v1Account),
        [[v1Account, v1Payload]],
      )
    })
  })

  describe("updateCodeVerifier / clearCodeVerifier", () => {
    it("should save and retrieve code verifier", () => {
      updateCodeVerifier("test-server", "verifier-123", "https://api.example.com")
      const entry = getAuthEntry("test-server", "https://api.example.com")
      assert.strictEqual(entry?.codeVerifier, "verifier-123")
    })

    it("should clear code verifier", () => {
      updateCodeVerifier("test-server", "verifier-123", "https://api.example.com")
      clearCodeVerifier("test-server", "https://api.example.com")
      const entry = getAuthEntry("test-server", "https://api.example.com")
      assert.strictEqual(entry?.codeVerifier, undefined)
    })
  })

  describe("updateOAuthState / getOAuthState / clearOAuthState", () => {
    it("should save and retrieve OAuth state", () => {
      updateOAuthState("test-server", "state-abc-123", "https://api.example.com")
      const state = getOAuthState("test-server", "https://api.example.com")
      assert.strictEqual(state, "state-abc-123")
    })

    it("should clear OAuth state", () => {
      updateOAuthState("test-server", "state-abc-123", "https://api.example.com")
      clearOAuthState("test-server", "https://api.example.com")
      const state = getOAuthState("test-server", "https://api.example.com")
      assert.strictEqual(state, undefined)
    })
  })

  describe("isTokenExpired", () => {
    it("should return null if no tokens", () => {
      const expired = isTokenExpired("expiry-test-null", "https://api.example.com")
      assert.strictEqual(expired, null)
    })

    it("should return false if no expiry", () => {
      updateTokens("expiry-test-no-expiry", { accessToken: "token" }, "https://api.example.com")
      const expired = isTokenExpired("expiry-test-no-expiry", "https://api.example.com")
      assert.strictEqual(expired, false)
    })

    it("should return true if expired", () => {
      updateTokens("expiry-test-expired", {
        accessToken: "token",
        expiresAt: 1, // Way in the past
      }, "https://api.example.com")
      const expired = isTokenExpired("expiry-test-expired", "https://api.example.com")
      assert.strictEqual(expired, true)
    })

    it("should return false if not expired", () => {
      updateTokens("expiry-test-future", {
        accessToken: "token",
        expiresAt: Date.now() / 1000 + 3600, // 1 hour from now
      }, "https://api.example.com")
      const expired = isTokenExpired("expiry-test-future", "https://api.example.com")
      assert.strictEqual(expired, false)
    })
  })

  describe("hasStoredTokens", () => {
    it("should return false if no tokens", () => {
      assert.strictEqual(hasStoredTokens("has-tokens-test-false", "https://api.example.com"), false)
    })

    it("should return true if tokens exist", () => {
      updateTokens("has-tokens-test-true", { accessToken: "token" }, "https://api.example.com")
      assert.strictEqual(hasStoredTokens("has-tokens-test-true", "https://api.example.com"), true)
    })
  })

  describe("clearAllCredentials", () => {
    it("should remove all credentials", () => {
      updateTokens("test-server", { accessToken: "token" }, "https://api.example.com")
      updateClientInfo("test-server", { clientId: "client" }, "https://api.example.com")
      updateCodeVerifier("test-server", "verifier", "https://api.example.com")

      clearAllCredentials("test-server", "https://api.example.com")

      assert.strictEqual(getAuthEntry("test-server", "https://api.example.com"), undefined)
    })
  })

  describe("clearClientInfo", () => {
    it("should only remove client info", () => {
      updateTokens("test-server", { accessToken: "token" }, "https://api.example.com")
      updateClientInfo("test-server", { clientId: "client" }, "https://api.example.com")

      clearClientInfo("test-server", "https://api.example.com")

      const entry = getAuthEntry("test-server", "https://api.example.com")
      assert.strictEqual(entry?.clientInfo, undefined)
      assert.strictEqual(entry?.tokens?.accessToken, "token")
    })
  })

  describe("clearTokens", () => {
    it("should only remove tokens", () => {
      updateTokens("test-server", { accessToken: "token" }, "https://api.example.com")
      updateClientInfo("test-server", { clientId: "client" }, "https://api.example.com")

      clearTokens("test-server", "https://api.example.com")

      const entry = getAuthEntry("test-server", "https://api.example.com")
      assert.strictEqual(entry?.tokens, undefined)
      assert.strictEqual(entry?.clientInfo?.clientId, "client")
    })
  })
})
