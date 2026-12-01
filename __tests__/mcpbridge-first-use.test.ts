import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeMcp } from "../init.ts";
import { computeServerHash, loadMetadataCache, saveMetadataCache } from "../metadata-cache.ts";
import { createMcpStatusSnapshot } from "../mcp-status.ts";
import { executeCall } from "../proxy-modes.ts";
import { createMcpRuntimeOwner } from "../runtime-owner.ts";
import { connectsOnFirstUseOnly, defaultIdleTimeoutFor } from "../idle-defaults.ts";
import type { ServerEntry } from "../types.ts";

describe("connectsOnFirstUseOnly", () => {
  it.each([
    [{ command: "xcrun", args: ["mcpbridge"] }, true],
    [{ command: "/usr/bin/xcrun", args: ["mcpbridge"] }, true],
    [{ command: "xcrun", args: ["--sdk", "macosx", "mcpbridge"] }, true],
    [{ command: "mcpbridge" }, true],
    [{ command: "/Applications/Xcode.app/Contents/Developer/usr/bin/mcpbridge", args: ["--x"] }, true],
    [{ command: "xcrun", args: ["simctl"] }, false],
    [{ command: "xcrun" }, false],
    [{ command: "node", args: ["mcpbridge"] }, false],
    [{ url: "https://example.com/mcpbridge" }, false],
    // Explicit startup lifecycles win over the first-use default.
    [{ command: "xcrun", args: ["mcpbridge"], lifecycle: "eager" }, false],
    [{ command: "xcrun", args: ["mcpbridge"], lifecycle: "keep-alive" }, false],
    [{ command: "xcrun", args: ["mcpbridge"], lifecycle: "lazy" }, true],
    // lazy-keep-alive connects on first use and only becomes resident afterwards.
    [{ command: "xcrun", args: ["mcpbridge"], lifecycle: "lazy-keep-alive" }, true],
  ] as [ServerEntry, boolean][])("%j -> %s", (definition, expected) => {
    expect(connectsOnFirstUseOnly(definition)).toBe(expected);
  });

  it("shares the Xcode bridge matcher with the idle-timeout default", () => {
    const definitions: ServerEntry[] = [
      { command: "xcrun", args: ["mcpbridge"] },
      { command: "mcpbridge" },
      { command: "xcrun", args: ["simctl"] },
      { command: "node", args: ["mcpbridge"] },
      { url: "https://example.com/mcpbridge" },
    ];
    for (const definition of definitions) {
      const bridge = defaultIdleTimeoutFor(definition) === 0;
      expect(connectsOnFirstUseOnly(definition)).toBe(bridge);
    }
  });
});

describe("connectsOnFirstUseOnly with OS-stored credentials", () => {
  const url = "https://example.com/mcp";
  it.each([
    [{ url, auth: "oauth" }, undefined, true],
    [{ url, auth: "oauth", lifecycle: "lazy" }, {}, true],
    [{ url, auth: "oauth", lifecycle: "lazy-keep-alive" }, undefined, true],
    [{ url, auth: "bearer", bearerTokenStore: true }, undefined, true],
    [{ url, auth: "bearer", bearerTokenStore: true, lifecycle: "lazy-keep-alive" }, undefined, true],
    // Explicit startup lifecycles opt back in.
    [{ url, auth: "oauth", lifecycle: "eager" }, undefined, false],
    [{ url, auth: "oauth", lifecycle: "keep-alive" }, undefined, false],
    [{ url, auth: "bearer", bearerTokenStore: true, lifecycle: "eager" }, undefined, false],
    [{ url, auth: "bearer", bearerTokenStore: true, lifecycle: "keep-alive" }, undefined, false],
    // Not OS-stored credentials.
    [{ url }, undefined, false],
    [{ url, auth: false }, undefined, false],
    [{ url, auth: { provider: "github" } }, undefined, false],
    [{ url, auth: "oauth" }, { oauthCredentialStore: "encrypted-file" }, false],
    [{ url, auth: "bearer", bearerToken: "t" }, undefined, false],
    [{ url, auth: "bearer", bearerTokenEnv: "TOKEN" }, undefined, false],
    [{ url, auth: "bearer", bearerTokenStore: true, bearerTokenEnv: "TOKEN" }, undefined, false],
    [{ url, auth: "bearer", bearerTokenStore: true, bearerToken: "t" }, undefined, false],
    [{ url, auth: "bearer" }, undefined, false],
    [{ url, auth: "oauth", oauth: false }, undefined, false],
    [{ url, auth: "bearer", bearerTokenStore: true, bearerToken: "" }, undefined, false],
    [{ url, auth: "bearer", bearerTokenStore: true, bearerTokenEnv: "" }, undefined, false],
    // Only HTTP servers reach the OS store; stdio and socket transports never do.
    [{ command: "node", auth: "oauth" }, undefined, false],
    [{ command: "node", auth: "bearer", bearerTokenStore: true }, undefined, false],
    [{ socket: "/tmp/mux.sock", auth: "oauth" }, undefined, false],
  ] as [ServerEntry, { oauthCredentialStore?: "encrypted-file" } | undefined, boolean][])("%j settings=%j -> %s", (definition, settings, expected) => {
    expect(connectsOnFirstUseOnly(definition, settings)).toBe(expected);
  });
});

describe.skipIf(process.platform === "win32")("Xcode mcpbridge servers connect only on first use", () => {
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  const originalDirectTools = process.env.MCP_DIRECT_TOOLS;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-mcp-mcpbridge-first-use-"));
    process.env.PI_CODING_AGENT_DIR = dir;
    delete process.env.MCP_DIRECT_TOOLS;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    if (originalDirectTools === undefined) delete process.env.MCP_DIRECT_TOOLS;
    else process.env.MCP_DIRECT_TOOLS = originalDirectTools;
    rmSync(dir, { recursive: true, force: true });
  });

  const fixture = fileURLToPath(new URL("./fixtures/prompts-server.mjs", import.meta.url));
  const spawnLogPath = () => join(dir, "spawns.log");
  /** Spawn log lines, one per launched server process, in launch order. */
  const spawned = (): string[] => {
    const path = spawnLogPath();
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf-8").split("\n").map(line => line.trim()).filter(Boolean);
  };
  /** Stand-in process named like the bridge launcher that logs its spawn and forwards to a real fixture server. */
  const shim = (name: string, dropArgs = 0) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\necho "${name}" >> "${spawnLogPath()}"\n${"shift\n".repeat(dropArgs)}exec "${process.execPath}" "${fixture}"\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const xcrun = () => shim("xcrun", 1);
  const bridge = () => shim("mcpbridge");

  const start = (mcpServers: Record<string, ServerEntry>, settings: Record<string, unknown> = {}) => initializeMcp(
    { getFlag: vi.fn() } as any,
    { cwd: dir, hasUI: false, mode: "print", signal: new AbortController().signal } as any,
    createMcpRuntimeOwner(),
    { config: { mcpServers, settings } },
  );

  it("spawns no bridge process at startup and records no discovery failure", async () => {
    const definitions: Record<string, ServerEntry> = {
      viaxcrun: { command: xcrun(), args: ["mcpbridge"], directTools: true },
      bare: { command: bridge(), directTools: true },
    };
    const state = await start(definitions);
    try {
      // Startup discovery and the direct-tool cache bootstrap both leave the bridge alone.
      expect(spawned()).toEqual([]);
      expect(state.manager.getConnection("viaxcrun")).toBeUndefined();
      expect(state.manager.getConnection("bare")).toBeUndefined();
      expect(loadMetadataCache()?.servers?.viaxcrun).toBeUndefined();
      expect(loadMetadataCache()?.servers?.bare).toBeUndefined();

      // Status reports a server that has not been used yet, never a failure.
      const snapshot = createMcpStatusSnapshot(state);
      for (const name of ["viaxcrun", "bare"]) {
        expect(snapshot.servers).toContainEqual(expect.objectContaining({ name, status: "not-connected" }));
      }
      expect(state.failureTracker.size).toBe(0);
    } finally {
      await state.owner.stop("test cleanup");
    }
  });

  it("leaves a stale cache entry untouched instead of marking discovery as failed", async () => {
    const definition: ServerEntry = { command: xcrun(), args: ["mcpbridge"] };
    // A cache entry for a different configuration is stale, so the server would normally be re-discovered.
    saveMetadataCache({
      version: 1,
      servers: { xcode: { configHash: "stale-hash", tools: [], resources: [], cachedAt: 1 } },
    });

    const state = await start({ xcode: definition });
    try {
      expect(spawned()).toEqual([]);
      const cached = loadMetadataCache()?.servers?.xcode;
      expect(cached?.configHash).toBe("stale-hash");
      expect(cached?.discoveryFailed).toBeUndefined();
      expect(state.failureTracker.size).toBe(0);
    } finally {
      await state.owner.stop("test cleanup");
    }
  });

  it("connects on first use and writes metadata to the cache", async () => {
    const definition: ServerEntry = { command: xcrun(), args: ["mcpbridge"] };
    const state = await start({ xcode: definition });
    try {
      expect(spawned()).toEqual([]);

      const result = await executeCall(state, "xcode_noop", {}, "xcode");
      expect(result).toMatchObject({ content: [{ type: "text", text: "ok" }] });

      expect(spawned()).toEqual(["xcrun"]);
      expect(state.manager.getConnection("xcode")?.status).toBe("connected");
      const cached = loadMetadataCache()?.servers?.xcode;
      expect(cached?.configHash).toBe(computeServerHash(definition, dir));
      expect(cached?.tools.map(tool => tool.name)).toContain("noop");
      expect(cached?.discoveryFailed).toBeUndefined();
      expect(createMcpStatusSnapshot(state).servers).toContainEqual(expect.objectContaining({ name: "xcode", status: "connected" }));
    } finally {
      await state.owner.stop("test cleanup");
    }
  });

  it.each(["eager", "keep-alive"])(
    "still connects at startup when the user sets lifecycle %s",
    async (lifecycle) => {
      const state = await start({ xcode: { command: xcrun(), args: ["mcpbridge"], lifecycle } as ServerEntry });
      try {
        expect(spawned()).toEqual(["xcrun"]);
        expect(state.manager.getConnection("xcode")?.status).toBe("connected");
        expect(loadMetadataCache()?.servers?.xcode?.tools.map(tool => tool.name)).toContain("noop");
      } finally {
        await state.owner.stop("test cleanup");
      }
    },
  );

  it("leaves non-Xcode servers on the existing startup-discovery path", async () => {
    const state = await start({
      xcode: { command: xcrun(), args: ["mcpbridge"] },
      plain: { command: shim("plain") },
    });
    try {
      // Only the ordinary server is discovered at startup; it keeps the default lazy lifecycle.
      expect(spawned()).toEqual(["plain"]);
      expect(state.manager.getConnection("xcode")).toBeUndefined();
      expect(state.toolMetadata.get("plain")?.map(tool => tool.name)).toContain("plain_noop");
      expect(loadMetadataCache()?.servers?.plain?.tools.map(tool => tool.name)).toContain("noop");
      expect(loadMetadataCache()?.servers?.xcode).toBeUndefined();
    } finally {
      await state.owner.stop("test cleanup");
    }
  });

  describe("stored-credential servers", () => {
    // HTTP servers that always answer 500 and log the request path: only whether (and when) a
    // connection is attempted matters to the startup policy, so no MCP handshake is needed.
    const servers: Server[] = [];
    let requested: string[] = [];
    let base = "";

    beforeEach(async () => {
      requested = [];
      const server = createServer((req, res) => {
        requested.push(req.url ?? "");
        req.resume();
        res.writeHead(500).end("down");
      });
      servers.push(server);
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    });

    const attempted = (name: string) => requested.some(path => path.startsWith(`/${name}`));
    const http = (name: string, extra: Partial<ServerEntry> = {}): ServerEntry =>
      ({ url: `${base}/${name}`, auth: "bearer", bearerTokenStore: true, ...extra } as ServerEntry);

    it("makes no request at startup or bootstrap, records no failure, and connects on first use", async () => {
      const state = await start({ stored: http("stored", { auth: "oauth", bearerTokenStore: undefined, directTools: true }) });
      try {
        expect(requested).toEqual([]);
        expect(state.manager.getConnection("stored")).toBeUndefined();
        expect(loadMetadataCache()?.servers?.stored).toBeUndefined();
        expect(state.failureTracker.size).toBe(0);
        expect(createMcpStatusSnapshot(state).servers).toContainEqual(expect.objectContaining({ name: "stored", status: "not-connected" }));

        await executeCall(state, "stored_noop", {}, "stored").catch(() => undefined);
        expect(attempted("stored")).toBe(true);
      } finally {
        await state.owner.stop("test cleanup");
      }
    });

    it("leaves a stale cache entry untouched for lazy-keep-alive bearer-store servers", async () => {
      saveMetadataCache({
        version: 1,
        servers: { stored: { configHash: "stale-hash", tools: [], resources: [], cachedAt: 1 } },
      });
      const state = await start({ stored: http("stored", { lifecycle: "lazy-keep-alive" }) });
      try {
        expect(requested).toEqual([]);
        expect(loadMetadataCache()?.servers?.stored?.discoveryFailed).toBeUndefined();
        expect(state.failureTracker.size).toBe(0);
      } finally {
        await state.owner.stop("test cleanup");
      }
    });

    it.each(["eager", "keep-alive"])("still connects at startup with lifecycle %s", async (lifecycle) => {
      const state = await start({ stored: http("stored", { lifecycle } as Partial<ServerEntry>) });
      try {
        expect(attempted("stored")).toBe(true);
      } finally {
        await state.owner.stop("test cleanup");
      }
    });

    it("keeps definitions that never select the OS store on the startup-discovery path", async () => {
      const state = await start({
        // Stdio shims with OS-store-looking auth fields: stdio never reaches the store.
        stdiooauth: { command: shim("stdiooauth"), auth: "oauth" } as ServerEntry,
        stdiobearer: { command: shim("stdiobearer"), auth: "bearer", bearerTokenStore: true } as ServerEntry,
        // HTTP definitions that bypass the store.
        oauthoff: http("oauthoff", { auth: "oauth", oauth: false, bearerTokenStore: undefined }),
        envbearer: http("envbearer", { bearerTokenEnv: "X" }),
        inlinebearer: http("inlinebearer", { bearerToken: "t" }),
        emptybearer: http("emptybearer", { bearerToken: "" }),
        emptyenv: http("emptyenv", { bearerTokenEnv: "" }),
        deferred: http("deferred"),
      });
      try {
        expect([...spawned()].sort()).toEqual(["stdiobearer", "stdiooauth"]);
        for (const name of ["oauthoff", "envbearer", "inlinebearer", "emptybearer", "emptyenv"]) expect(attempted(name)).toBe(true);
        expect(attempted("deferred")).toBe(false);
        expect(state.manager.getConnection("deferred")).toBeUndefined();
      } finally {
        await state.owner.stop("test cleanup");
      }
    });

    it("does not defer encrypted-file OAuth", async () => {
      const state = await start(
        { enc: http("enc", { auth: "oauth", bearerTokenStore: undefined }) },
        { oauthCredentialStore: "encrypted-file" },
      );
      try {
        expect(attempted("enc")).toBe(true);
      } finally {
        await state.owner.stop("test cleanup");
      }
    });
  });
});
