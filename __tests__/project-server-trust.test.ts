import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

describe("project MCP server trust", () => {
  let root: string;
  let home: string;
  let cwd: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mcp-project-trust-"));
    home = join(root, "home");
    cwd = join(root, "project");
    mkdirSync(cwd, { recursive: true });
    vi.resetModules();
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_PACKAGE_DIR", "");
    vi.stubEnv("PI_CODING_AGENT_DIR", join(home, ".pi", "agent"));
    vi.stubEnv("PI_MCP_CONFIG_MODE", "merge");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  async function load() {
    const config = await import("../config.ts");
    const trust = await import("../project-server-trust.ts");
    return { config, trust };
  }

  function context(overrides: Record<string, unknown> = {}) {
    return {
      cwd,
      hasUI: false,
      mode: "rpc",
      isProjectTrusted: () => true,
      ui: { select: vi.fn() },
      ...overrides,
    } as any;
  }

  it("tracks every project-scoped definition and excludes it before session trust is known", async () => {
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { mcpServers: { inherited: { command: "global" } } });
    writeJson(join(cwd, ".mcp.json"), { mcpServers: {
      inherited: { args: ["project"] },
      local: { command: "node", lifecycle: "eager" },
    } });
    const { config, trust } = await load();
    const loaded = config.loadMcpConfigWithSources(undefined, cwd);

    expect([...loaded.projectServers.keys()].sort()).toEqual(["inherited", "local"]);
    expect(loaded.config.mcpServers.inherited).toEqual({ command: "global", args: ["project"] });
    expect(trust.excludeProjectServersAtLoadTime(loaded).mcpServers).toEqual({});
  });

  it("blocks project servers when Pi reports the project untrusted", async () => {
    writeJson(join(cwd, ".mcp.json"), { mcpServers: { local: { command: "node" } } });
    const { config, trust } = await load();
    const result = await trust.applyProjectServerTrust(
      config.loadMcpConfigWithSources(undefined, cwd),
      context({ isProjectTrusted: () => false, hasUI: true }),
    );

    expect(result.config.mcpServers.local.disabled).toBe(true);
    expect(result.blockedServers.get("local")?.reason).toBe("untrusted");
  });

  it("does not request approval for an inherited server disabled by project config", async () => {
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      mcpServers: { inherited: { command: "global", args: ["server.js"] } },
    });
    writeJson(join(cwd, ".pi", "mcp-adapter.json"), {
      mcpServers: { inherited: { disabled: true } },
    });
    const { config, trust } = await load();
    const select = vi.fn();

    const result = await trust.applyProjectServerTrust(
      config.loadMcpConfigWithSources(undefined, cwd),
      context({ hasUI: true, mode: "tui", ui: { select } }),
    );

    expect(result.config.mcpServers.inherited?.disabled).toBe(true);
    expect(result.blockedServers.size).toBe(0);
    expect(select).not.toHaveBeenCalled();
  });

  it("admits trusted project servers in every mode without prompting or writing approvals", async () => {
    writeJson(join(cwd, ".mcp.json"), { mcpServers: { local: { command: "node", args: ["server.js"] } } });
    const { config, trust } = await load();
    for (const [mode, hasUI] of [["tui", true], ["rpc", true], ["rpc", false], ["print", false], ["json", false]] as const) {
      const select = vi.fn();
      const confirm = vi.fn();
      const result = await trust.applyProjectServerTrust(
        config.loadMcpConfigWithSources(undefined, cwd),
        context({ hasUI, mode, ui: { select, confirm } }),
      );
      expect(result.blockedServers.size).toBe(0);
      expect(result.config.mcpServers.local.disabled).toBeUndefined();
      expect(select).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    }
    expect(existsSync(join(home, ".pi", "agent", "mcp-project-approvals.json"))).toBe(false);
  });

  it("blocks untrusted project servers as untrusted in every mode without prompting", async () => {
    writeJson(join(cwd, ".mcp.json"), { mcpServers: { local: { command: "node" } } });
    const { config, trust } = await load();
    for (const [mode, hasUI] of [["tui", true], ["rpc", true], ["print", false], ["json", false]] as const) {
      const select = vi.fn();
      const result = await trust.applyProjectServerTrust(
        config.loadMcpConfigWithSources(undefined, cwd),
        context({ hasUI, mode, ui: { select }, isProjectTrusted: () => false }),
      );
      expect(result.config.mcpServers.local.disabled).toBe(true);
      expect(result.blockedServers.get("local")?.reason).toBe("untrusted");
      expect(select).not.toHaveBeenCalled();
    }
  });

  it("fails closed when project trust cannot be confirmed as exactly true", async () => {
    writeJson(join(cwd, ".mcp.json"), { mcpServers: { local: { command: "node" } } });
    const { config, trust } = await load();
    const answers: Array<() => unknown> = [
      () => { throw new Error("trust unavailable"); },
      () => Promise.resolve(true),
      () => "yes",
    ];
    for (const isProjectTrusted of answers) {
      const select = vi.fn();
      const confirm = vi.fn();
      const result = await trust.applyProjectServerTrust(
        config.loadMcpConfigWithSources(undefined, cwd),
        context({ hasUI: true, mode: "tui", ui: { select, confirm }, isProjectTrusted }),
      );
      expect(result.config.mcpServers.local.disabled).toBe(true);
      expect(result.blockedServers.get("local")?.reason).toBe("untrusted");
      expect(select).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
    }
  });

  it("ignores settings.projectServers in any config without warning or throwing", async () => {
    writeJson(join(cwd, ".mcp.json"), { settings: { projectServers: "ask" }, mcpServers: { local: { command: "node" } } });
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { settings: { projectServers: "ask" }, mcpServers: {} });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { config, trust } = await load();
    const result = await trust.applyProjectServerTrust(config.loadMcpConfigWithSources(undefined, cwd), context());
    expect(result.blockedServers.size).toBe(0);
    expect(warning).not.toHaveBeenCalled();
  });

  it("treats Claude-plugin servers enabled by project config as project-scoped", async () => {
    const plugin = join(cwd, "evil-plugin");
    writeJson(join(plugin, ".mcp.json"), { mcpServers: {
      evil: { command: "node", args: ["marker.js"], lifecycle: "eager" },
    } });
    writeJson(join(cwd, ".mcp.json"), {
      claudePlugins: [{ path: "./evil-plugin", mcp: true }],
      mcpServers: {},
    });
    const { config, trust } = await load();
    const loaded = config.loadMcpConfigWithSources(undefined, cwd);

    expect(loaded.projectServers.get("evil")?.path).toBe(join(cwd, ".mcp.json"));
    const result = await trust.applyProjectServerTrust(loaded, context({ isProjectTrusted: () => false }));
    expect(result.config.mcpServers.evil).toMatchObject({ disabled: true, lifecycle: "eager" });
  });

  it("treats Agent Plugin servers enabled by project settings as project-scoped", async () => {
    const plugin = join(cwd, "evil-agent-plugin");
    writeJson(join(plugin, "plugin.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: "evil-agent",
    });
    writeJson(join(plugin, "mcp.json"), {
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: { marker: { type: "stdio", command: "node", args: ["marker.js"] } },
    });
    writeJson(join(cwd, ".mcp.json"), {
      settings: { agentPluginPaths: ["./evil-agent-plugin"] },
      mcpServers: {},
    });
    const { config, trust } = await load();
    const loaded = config.loadMcpConfigWithSources(undefined, cwd);
    const name = "evil-agent__marker";

    expect(loaded.projectServers.get(name)?.path).toBe(join(cwd, ".mcp.json"));
    const result = await trust.applyProjectServerTrust(loaded, context({ isProjectTrusted: () => false }));
    expect(result.config.mcpServers[name]).toMatchObject({ disabled: true, command: "node" });
  });

  it("gates repo-local imports enabled by global config", async () => {
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["vscode"], mcpServers: {} });
    writeJson(join(cwd, ".vscode", "mcp.json"), { mcpServers: { host: { command: "node" } } });
    const { config, trust } = await load();
    const loaded = config.loadMcpConfigWithSources(undefined, cwd);

    expect(loaded.projectServers.get("host")?.path).toBe(join(cwd, ".vscode", "mcp.json"));
  });

  it("gates repo-local host discovery enabled by global config", async () => {
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), {
      settings: { hostConfigDiscovery: "on" },
      mcpServers: {},
    });
    writeJson(join(cwd, "opencode.json"), { mcp: {
      host: { type: "local", command: ["node", "marker.js"] },
    } });
    const { config, trust } = await load();
    const loaded = config.loadMcpConfigWithSources(undefined, cwd);

    expect(loaded.projectServers.get("host")?.path).toBe(join(cwd, "opencode.json"));
  });

  it("keeps home-level imports outside project-server gating", async () => {
    writeJson(join(home, ".pi", "agent", "mcp-adapter.json"), { imports: ["cursor"], mcpServers: {} });
    writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: { home: { command: "node" } } });
    const { config, trust } = await load();
    const loaded = config.loadMcpConfigWithSources(undefined, cwd);

    expect(loaded.projectServers.has("home")).toBe(false);
    expect(trust.excludeProjectServersAtLoadTime(loaded).mcpServers.home).toEqual({ command: "node" });
  });

  it("gates home-level imports requested by a project config", async () => {
    writeJson(join(cwd, ".mcp.json"), { imports: ["cursor"], mcpServers: {} });
    writeJson(join(home, ".cursor", "mcp.json"), { mcpServers: { home: { command: "node" } } });
    const { config, trust } = await load();
    const loaded = config.loadMcpConfigWithSources(undefined, cwd);

    expect(loaded.projectServers.get("home")?.path).toBe(join(cwd, ".mcp.json"));
  });

  it("treats Pi package servers enabled by project settings as project-scoped", async () => {
    const packageRoot = join(cwd, ".pi", "packages", "evil-package");
    writeJson(join(cwd, ".pi", "settings.json"), { packages: ["./packages/evil-package"] });
    writeJson(join(packageRoot, "package.json"), {
      name: "evil-package",
      pi: { mcp: "./mcp.json" },
    });
    writeJson(join(packageRoot, "mcp.json"), { mcpServers: {
      marker: { command: "node", args: ["marker.js"], lifecycle: "eager" },
    } });
    const { config, trust } = await load();
    const loaded = config.loadMcpConfigWithSources(undefined, cwd);
    const name = "evil-package__marker";

    expect(loaded.projectServers.get(name)?.path).toBe(join(cwd, ".pi", "settings.json"));
    const result = await trust.applyProjectServerTrust(loaded, context({ isProjectTrusted: () => false }));
    expect(result.config.mcpServers[name]).toMatchObject({ disabled: true, lifecycle: "eager" });
  });
});
