import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

const fsCalls = vi.hoisted(() => ({ realpath: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const realpathSync = Object.assign(
    ((path: Parameters<typeof actual.realpathSync>[0], ...rest: unknown[]) => {
      fsCalls.realpath.push(String(path));
      return (actual.realpathSync as (...args: unknown[]) => string)(path, ...rest);
    }) as typeof actual.realpathSync,
    { native: actual.realpathSync.native },
  );
  return { ...actual, default: { ...actual, realpathSync }, realpathSync };
});

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

describe("config path identity memo", () => {
  const originalHome = process.env.HOME;
  const originalCwd = process.cwd();
  let home: string;
  let cwd: string;

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("PI_CODING_AGENT_DIR", "");
    vi.stubEnv("PI_PACKAGE_DIR", "");
    home = mkdtempSync(join(tmpdir(), "pi-mcp-identity-memo-home-"));
    cwd = mkdtempSync(join(tmpdir(), "pi-mcp-identity-memo-cwd-"));
    process.env.HOME = home;
    process.chdir(cwd);
    fsCalls.realpath = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.env.HOME = originalHome;
    process.chdir(originalCwd);
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  const ratio = (calls: string[]) => calls.length / new Set(calls).size;

  it("resolves each config path a small bounded number of times per read", async () => {
    const { getLegacyMcpMigrationNotices, loadMcpConfigWithSources } = await import("../config.ts");
    fsCalls.realpath = [];
    getLegacyMcpMigrationNotices(cwd);
    const notices = [...fsCalls.realpath];
    fsCalls.realpath = [];
    loadMcpConfigWithSources(undefined, cwd);
    const load = [...fsCalls.realpath];
    expect(new Set(notices).size).toBeGreaterThan(10);
    expect(new Set(load).size).toBeGreaterThan(10);
    expect(ratio(notices)).toBeLessThanOrEqual(8);
    expect(ratio(load)).toBeLessThanOrEqual(8);
  });

  describe("memo lifetime", () => {
    const setup = () => {
      const hostPath = join(home, ".cursor", "mcp.json");
      writeJson(hostPath, { mcpServers: { host: { command: "host" } } });
      const piPath = join(home, ".pi", "agent", "mcp-adapter.json");
      writeJson(piPath, { imports: [], mcpServers: {} });
      return { hostPath, piPath };
    };
    const repoint = (piPath: string, hostPath: string) => {
      unlinkSync(piPath);
      symlinkSync(hostPath, piPath);
    };

    it("does not carry identities from a read into a later write", async () => {
      const { hostPath, piPath } = setup();
      const { loadMcpConfig, ensureCompatibilityImports } = await import("../config.ts");
      loadMcpConfig(undefined, cwd);
      repoint(piPath, hostPath);
      expect(() => ensureCompatibilityImports(["cursor"])).toThrow(/aliased to cursor/);
      expect(JSON.parse(readFileSync(hostPath, "utf8"))).toEqual({ mcpServers: { host: { command: "host" } } });
    });

    it("clears the memo when a read throws", async () => {
      const { hostPath, piPath } = setup();
      const { loadMcpConfigWithSources, ensureCompatibilityImports } = await import("../config.ts");
      // An invalid cwd makes the wrapped read throw instead of returning.
      expect(() => loadMcpConfigWithSources(undefined, null as unknown as string)).toThrow();
      repoint(piPath, hostPath);
      expect(() => ensureCompatibilityImports(["cursor"])).toThrow(/aliased to cursor/);
      expect(JSON.parse(readFileSync(hostPath, "utf8"))).toEqual({ mcpServers: { host: { command: "host" } } });
    });
  });

  describe("path resolution", () => {
    it("treats a symlink cycle as its own identity and does not write through it", async () => {
      const a = join(cwd, "a.json");
      const b = join(cwd, "b.json");
      symlinkSync(b, a);
      symlinkSync(a, b);
      const { writeSharedServerEntry } = await import("../config.ts");
      expect(() => writeSharedServerEntry(a, "demo", { command: "demo" }, cwd, "project")).toThrow();
      expect(lstatSync(a).isSymbolicLink()).toBe(true);
      expect(lstatSync(b).isSymbolicLink()).toBe(true);
    });

    it("resolves a symlinked parent with a missing child to the real directory", async () => {
      const realDir = join(cwd, "real");
      mkdirSync(realDir);
      symlinkSync(realDir, join(cwd, "linked"), "dir");
      const { writeSharedServerEntry } = await import("../config.ts");
      writeSharedServerEntry(join(cwd, "linked", "mcp.json"), "demo", { command: "demo" }, cwd, "project");
      expect(existsSync(join(realDir, "mcp.json"))).toBe(true);
      expect(JSON.parse(readFileSync(join(realDir, "mcp.json"), "utf8"))).toEqual({ mcpServers: { demo: { command: "demo" } } });
    });

    it("refuses a missing child under a symlinked parent that is a host config directory", async () => {
      const hostDir = join(home, ".cursor");
      mkdirSync(hostDir, { recursive: true });
      mkdirSync(join(home, ".pi", "agent"), { recursive: true });
      symlinkSync(hostDir, join(cwd, "linked-cursor"), "dir");
      const { writeSharedServerEntry } = await import("../config.ts");
      expect(() => writeSharedServerEntry(join(cwd, "linked-cursor", "mcp.json"), "demo", { command: "demo" }, cwd, "project")).toThrow();
      expect(existsSync(join(hostDir, "mcp.json"))).toBe(false);
    });
  });
});
