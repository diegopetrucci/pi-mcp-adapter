import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getTestAuthSecretStoreEntries,
  getTestAuthSecretStoreReadCount,
  resetTestAuthSecretStore,
  saveAuthEntry,
  setTestAuthSecretStoreEntry,
} from "../mcp-auth.ts";
import { McpServerManager } from "../server-manager.ts";

// Real SDK client and transports against a real HTTP server that always challenges.
describe("implicit OAuth with a malformed stored record (real SDK path)", () => {
  let server: Server;
  let requests: number;
  let url: string;

  beforeEach(async () => {
    process.env.PI_MCP_ADAPTER_TEST_AUTH_STORE = "memory";
    resetTestAuthSecretStore();
    requests = 0;
    server = createServer((req, res) => {
      requests++;
      req.resume();
      res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end("unauthorized");
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });

  afterEach(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    resetTestAuthSecretStore();
  });

  it.each([
    ["streamable-http", undefined],
    ["sse", "sse" as const],
  ])("surfaces the original malformed-record error on a 401 challenge (%s), with one store read and no provider", async (_name, httpTransport) => {
    saveAuthEntry("malformed", { tokens: { accessToken: "x" } }, url);
    const entries = getTestAuthSecretStoreEntries();
    expect(entries).toHaveLength(1);
    setTestAuthSecretStoreEntry(entries[0]![0], JSON.stringify({ tokens: { refreshToken: "missing-access-token" } }));
    const reads = getTestAuthSecretStoreReadCount();

    const manager = new McpServerManager();
    const error = await manager.connect("malformed", httpTransport ? { url, httpTransport } : { url }).catch((caught: unknown) => caught);

    expect(requests).toBeGreaterThan(0);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("Failed to parse OAuth credentials for malformed");
    expect(getTestAuthSecretStoreReadCount() - reads).toBe(1);
  });
});
