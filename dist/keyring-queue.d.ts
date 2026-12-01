/**
 * Process-wide job queue for async credential-store work. A job is one whole
 * credential operation (e.g. read -> validate -> patch -> write -> cache
 * publication), so read-modify-write sequences cannot interleave.
 *
 * - Lanes: one shared "native" lane (OAuth + bearer + recognized test stores) with
 *   concurrency 1 so at most one OS prompt / libuv worker is outstanding, and an
 *   independent "encrypted-file" lane so file-backed stores never wait behind a
 *   keychain prompt.
 * - Jobs keep an explicit waiting list. Aborting a WAITING job unlinks it at once
 *   and drops its closure/payload. An optional `preflight` runs when the job
 *   reaches the head and may veto it (authority/abort checks) before any side effect.
 * - Abort never interrupts a STARTED job: its real settlement releases the lane.
 *   Only jobs flagged `earlyReject` (readers) reject their caller promptly.
 * - `key` (a server name) lets callers ask synchronously whether credential jobs
 *   for that server are queued or in flight.
 */
export type KeyringLane = "native" | "encrypted-file";
export interface KeyringJobOptions {
    lane?: KeyringLane;
    /** Server name used by hasPendingKeyringJobs(). */
    key?: string;
    /** Marks a job that may write/remove; see hasPendingKeyringJobs({ mutationsOnly }). */
    mutates?: boolean;
    signal?: AbortSignal | undefined;
    /** Runs at the head of the lane, before the task; throw to cancel the job without side effects. */
    preflight?: () => void;
    /** Reject the caller as soon as the signal aborts, even while the task runs (lane is still held). */
    earlyReject?: boolean;
}
export declare function runKeyringJob<T>(options: KeyringJobOptions, task: () => Promise<T> | T): Promise<T>;
/** Single native call as its own job (bearer store, plain store primitives). */
export declare function runKeyringOperation<T>(task: () => Promise<T> | T, signal?: AbortSignal, lane?: KeyringLane): Promise<T>;
/** True when credential jobs keyed by `key` are queued or in flight. */
export declare function hasPendingKeyringJobs(key: string, opts?: {
    mutationsOnly?: boolean;
}): boolean;
