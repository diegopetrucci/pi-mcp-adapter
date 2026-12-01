import { spawn } from "node:child_process";

export interface AsyncSubprocessResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  /** Spawn failure, timeout, output-bound overflow or stdin failure (mirrors spawnSync's `error`). */
  error?: Error;
}

/**
 * Awaitable twin of the spawnSync calls used for Linux keyring recovery: stdin
 * input, bounded stdout, SIGKILL on timeout. Never blocks the event loop.
 * Resolves (never rejects) so callers can map errors like they do for spawnSync.
 * On timeout/overflow it stops collecting, destroys the parent-side pipes and
 * settles on the direct child's exit, without waiting for grandchildren that
 * inherited stdout.
 */
export function runSubprocessAsync(
  command: string,
  args: string[],
  options: { input: string; timeout: number; maxBuffer: number },
): Promise<AsyncSubprocessResult> {
  return new Promise((resolve) => {
    let settled = false;
    let stopped = false;
    let bytes = 0;
    const parts: Buffer[] = [];
    let failure: Error | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (status: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, signal, stdout: Buffer.concat(parts).toString("utf8"), ...(failure ? { error: failure } : {}) });
    };
    const abort = (error: Error): void => {
      failure ??= error;
      if (stopped) return;
      stopped = true;
      child?.stdout?.destroy();
      child?.stdin?.destroy();
      child?.kill("SIGKILL");
    };
    const timer = setTimeout(() => abort(new Error(`spawn ${command} ETIMEDOUT`)), options.timeout);
    try {
      child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true });
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
      finish(null, null);
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stopped) return;
      if (bytes + chunk.length > options.maxBuffer) {
        abort(new Error(`spawn ${command} ENOBUFS`));
        return;
      }
      bytes += chunk.length;
      parts.push(chunk);
    });
    child.on("error", (error) => {
      failure ??= error;
      finish(null, null);
    });
    // 'exit' (not 'close'): do not wait for grandchildren holding inherited stdout.
    // Once stopped we ignore the pipes; otherwise let buffered output drain first.
    child.on("exit", (status, signal) => {
      if (stopped || !child?.stdout || child.stdout.destroyed || child.stdout.readableEnded) finish(status, signal);
      else {
        child.stdout.once("close", () => finish(status, signal));
        child.stdout.once("end", () => finish(status, signal));
      }
    });
    child.stdin?.on("error", (error) => abort(error));
    child.stdin?.end(options.input);
  });
}
