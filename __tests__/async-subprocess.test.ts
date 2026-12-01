import { describe, expect, it } from "vitest";
import { runSubprocessAsync } from "../async-subprocess.ts";

const node = process.execPath;

describe("runSubprocessAsync", () => {
  it("returns stdout and status for a normal run", async () => {
    const result = await runSubprocessAsync(node, ["-e", "process.stdin.pipe(process.stdout)"], { input: "hello", timeout: 5000, maxBuffer: 1024 });
    expect(result).toMatchObject({ status: 0, stdout: "hello" });
    expect(result.error).toBeUndefined();
  });

  it("bounds output by bytes, not string length", async () => {
    // 600 chars but 1200 bytes: exceeds a 1000-byte maxBuffer.
    const result = await runSubprocessAsync(node, ["-e", "process.stdout.write('é'.repeat(600))"], { input: "", timeout: 5000, maxBuffer: 1000 });
    expect(result.error?.message).toContain("ENOBUFS");
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(1000);
  });

  it("settles on timeout without waiting for a grandchild holding inherited stdout", async () => {
    const script = "require('child_process').spawn('sleep',['4'],{stdio:['ignore','inherit','ignore'],detached:true}).unref();setInterval(()=>{},1000)";
    const started = Date.now();
    const result = await runSubprocessAsync(node, ["-e", script], { input: "", timeout: 300, maxBuffer: 1024 });
    expect(result.error?.message).toContain("ETIMEDOUT");
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it("treats a stdin write error (child closed stdin early) as a failure", async () => {
    const result = await runSubprocessAsync(node, ["-e", "process.exit(0)"], { input: "x".repeat(8 * 1024 * 1024), timeout: 5000, maxBuffer: 1024 });
    expect(result.error).toBeDefined();
  });
});
