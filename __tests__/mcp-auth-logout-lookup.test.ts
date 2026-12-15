import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const mocks = vi.hoisted(() => ({ afterLookup: undefined as undefined | (() => void) }));

vi.mock("../mcp-callback-server.ts", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // Runs right after removeAuth's pending-callback state lookup and before its abort check.
  stopCallbackServerIfIdle: vi.fn(async () => { mocks.afterLookup?.(); }),
}));

import { getAuthStatus, removeAuth } from "../mcp-auth-flow.ts";
import {
  getAuthEntry,
  getAuthEntryFilePath,
  getTestAuthSecretStoreEntries,
  resetTestAuthSecretStore,
  saveAuthEntry,
} from "../mcp-auth.ts";

const NAME = "sentry";
const URL_ = "https://mcp.example.com/sentry/project-a";
const v2Account = (name: string, url: string) => `v2-sha256-${createHash("sha256").update(JSON.stringify([name, url])).digest("hex")}`;

describe("removeAuth pending-callback state lookup", () => {
  let dir: string;
  const savedDir = process.env.MCP_OAUTH_DIR;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-mcp-logout-lookup-"));
    process.env.MCP_OAUTH_DIR = join(dir, "plaintext");
    resetTestAuthSecretStore();
    mocks.afterLookup = undefined;
  });
  afterEach(() => {
    if (savedDir === undefined) delete process.env.MCP_OAUTH_DIR;
    else process.env.MCP_OAUTH_DIR = savedDir;
    resetTestAuthSecretStore();
    rmSync(dir, { recursive: true, force: true });
  });

  function writePlaintextFile(content: string): string {
    const path = getAuthEntryFilePath(NAME);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, "utf-8");
    return path;
  }

  it("a malformed plaintext file does not block logout: the v2 entry is still cleared", async () => {
    saveAuthEntry(NAME, { tokens: { accessToken: "secure" } }, URL_);
    const path = writePlaintextFile("{ not valid json");

    await expect(removeAuth(NAME, URL_)).resolves.toBeUndefined();

    expect(getTestAuthSecretStoreEntries()).toEqual([]);
    expect(readFileSync(path, "utf-8")).toBe("{ not valid json"); // unattributable: left untouched
  });

  it("logout aborted after the lookup creates no v2 entry from a plaintext-only credential", async () => {
    const content = JSON.stringify({ tokens: { accessToken: "legacy" }, oauthState: "pending", serverUrl: URL_ });
    const path = writePlaintextFile(content);
    const controller = new AbortController();
    mocks.afterLookup = () => controller.abort();

    await expect(removeAuth(NAME, URL_, { signal: controller.signal })).rejects.toThrow();

    expect(getTestAuthSecretStoreEntries().map(([account]) => account)).not.toContain(v2Account(NAME, URL_));
    expect(getTestAuthSecretStoreEntries()).toEqual([]);
    expect(existsSync(path)).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe(content);
    // The credential is still migratable by an ordinary read afterwards.
    expect(getAuthEntry(NAME, URL_)?.tokens?.accessToken).toBe("legacy");
  });

  it("getAuthStatus is status-only: matching plaintext is neither imported nor deleted, and no v2 entry is written", async () => {
    const content = JSON.stringify({ tokens: { accessToken: "legacy" }, serverUrl: URL_ });
    const path = writePlaintextFile(content);

    await expect(getAuthStatus(NAME, URL_)).resolves.toBe("authenticated");

    expect(getTestAuthSecretStoreEntries()).toEqual([]);
    expect(readFileSync(path, "utf-8")).toBe(content);
  });

  it("getAuthStatus ignores a plaintext file recording another URL", async () => {
    const content = JSON.stringify({ tokens: { refreshToken: "malformed" }, serverUrl: "https://mcp.example.com/other" });
    const path = writePlaintextFile(content);

    await expect(getAuthStatus(NAME, URL_)).resolves.toBe("not_authenticated");

    expect(getTestAuthSecretStoreEntries()).toEqual([]);
    expect(readFileSync(path, "utf-8")).toBe(content);
  });
});
