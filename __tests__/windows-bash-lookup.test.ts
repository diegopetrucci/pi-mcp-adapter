import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ spawnSync: vi.fn(), existsSync: vi.fn() }));

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawnSync: mocks.spawnSync,
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(),
  existsSync: mocks.existsSync,
}));

describe("Windows bash lookup", () => {
  const platform = process.platform;
  const programFiles = process.env.ProgramFiles;
  const programFilesX86 = process.env["ProgramFiles(x86)"];

  afterEach(() => {
    Object.defineProperty(process, "platform", { configurable: true, value: platform });
    if (programFiles === undefined) delete process.env.ProgramFiles;
    else process.env.ProgramFiles = programFiles;
    if (programFilesX86 === undefined) delete process.env["ProgramFiles(x86)"];
    else process.env["ProgramFiles(x86)"] = programFilesX86;
    mocks.spawnSync.mockReset();
    mocks.existsSync.mockReset();
  });

  it("searches PATH only and skips the legacy WSL launcher", async () => {
    const { getWindowsCommandBash, resetWindowsCommandBashCache } = await import("../utils.ts");
    resetWindowsCommandBashCache();
    delete process.env.ProgramFiles;
    delete process.env["ProgramFiles(x86)"];
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
    mocks.existsSync.mockReturnValue(true);
    mocks.spawnSync.mockReturnValue({
      status: 0,
      stdout: "C:\\Windows\\System32\\bash.exe\r\nD:\\tools\\bin\\bash.exe\r\n",
    });

    expect(getWindowsCommandBash()).toBe("D:\\tools\\bin\\bash.exe");
    expect(mocks.spawnSync).toHaveBeenCalledWith("where", ["$PATH:bash.exe"], expect.anything());
    resetWindowsCommandBashCache();
  });
});
