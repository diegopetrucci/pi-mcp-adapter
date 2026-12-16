import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

vi.mock("../server-manager.ts", () => ({
  isTransientHttpConnectError: () => false,
  McpServerManager: vi.fn().mockImplementation(function (this: any) {
    this.setDefaultRequestTimeoutMs = vi.fn();
    this.setAuthStorageOptions = vi.fn();
    this.setSamplingConfig = vi.fn();
    this.setElicitationConfig = vi.fn();
    this.getConnection = vi.fn();
    this.connect = vi.fn();
  }),
}));

describe("initializeMcp project trust start signal", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mcp-trust-start-"));
    vi.stubEnv("HOME", join(root, "home"));
    vi.stubEnv("PI_PACKAGE_DIR", "");
    vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "home", ".pi", "agent"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("signals trust resolved without ever prompting for project-server approval", async () => {
    const cwd = join(root, "project");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { local: { command: "node" } } }));
    const select = vi.fn();
    const onProjectTrustResolved = vi.fn();
    const { initializeMcp } = await import("../init.ts");

    const initialization = initializeMcp(
      { getFlag: vi.fn() } as unknown as ExtensionAPI,
      {
        cwd,
        hasUI: true,
        mode: "rpc",
        isProjectTrusted: () => true,
        ui: { select, notify: vi.fn(), setStatus: vi.fn() },
        modelRegistry: {},
        signal: undefined,
      } as unknown as ExtensionContext,
      undefined,
      { onProjectTrustResolved },
    );
    await initialization;
    expect(select).not.toHaveBeenCalled();
    expect(onProjectTrustResolved).toHaveBeenCalledTimes(1);
  });
});
