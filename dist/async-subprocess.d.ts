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
export declare function runSubprocessAsync(command: string, args: string[], options: {
    input: string;
    timeout: number;
    maxBuffer: number;
}): Promise<AsyncSubprocessResult>;
