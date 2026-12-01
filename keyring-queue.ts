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

interface Job {
  task: (() => unknown) | undefined;
  resolve: ((value: any) => void) | undefined;
  reject: ((error: unknown) => void) | undefined;
  options: KeyringJobOptions;
  onAbort: (() => void) | undefined;
  settled: boolean;
}

const lanes: Record<KeyringLane, { waiting: Job[]; running: boolean }> = {
  "native": { waiting: [], running: false },
  "encrypted-file": { waiting: [], running: false },
};
const pendingByKey = new Map<string, { all: number; mutations: number }>();

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

function track(job: Job, delta: 1 | -1): void {
  const key = job.options.key;
  if (key === undefined) return;
  const counts = pendingByKey.get(key) ?? { all: 0, mutations: 0 };
  counts.all += delta;
  if (job.options.mutates) counts.mutations += delta;
  if (counts.all <= 0) pendingByKey.delete(key);
  else pendingByKey.set(key, counts);
}

function settle(job: Job, outcome: { ok: true; value: unknown } | { ok: false; error: unknown }): void {
  if (job.settled) return;
  job.settled = true;
  const { resolve, reject } = job;
  job.task = undefined; // drop closure + captured payloads
  job.resolve = undefined;
  job.reject = undefined;
  if (job.onAbort) job.options.signal?.removeEventListener("abort", job.onAbort);
  job.onAbort = undefined;
  if (outcome.ok) resolve?.(outcome.value);
  else reject?.(outcome.error);
}

async function execute(laneName: KeyringLane, job: Job): Promise<void> {
  const lane = lanes[laneName];
  try {
    const signal = job.options.signal;
    if (signal?.aborted) throw abortReason(signal);
    job.options.preflight?.();
    const task = job.task;
    if (!task) return;
    settle(job, { ok: true, value: await task() });
  } catch (error) {
    settle(job, { ok: false, error });
  } finally {
    track(job, -1);
    lane.running = false;
    pump(laneName);
  }
}

function pump(laneName: KeyringLane): void {
  const lane = lanes[laneName];
  if (lane.running) return;
  const job = lane.waiting.shift();
  if (!job) return;
  lane.running = true;
  // Without earlyReject a started job outlives its abort signal.
  if (!job.options.earlyReject && job.onAbort) {
    job.options.signal?.removeEventListener("abort", job.onAbort);
    job.onAbort = undefined;
  }
  void execute(laneName, job);
}

export function runKeyringJob<T>(options: KeyringJobOptions, task: () => Promise<T> | T): Promise<T> {
  const signal = options.signal;
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  const laneName = options.lane ?? "native";
  return new Promise<T>((resolve, reject) => {
    const job: Job = { task, resolve, reject, options, onAbort: undefined, settled: false };
    track(job, 1);
    if (signal) {
      job.onAbort = () => {
        const waiting = lanes[laneName].waiting;
        const index = waiting.indexOf(job);
        if (index !== -1) {
          waiting.splice(index, 1);
          track(job, -1);
          settle(job, { ok: false, error: abortReason(signal) });
        } else if (options.earlyReject) {
          settle(job, { ok: false, error: abortReason(signal) });
        }
      };
      signal.addEventListener("abort", job.onAbort, { once: true });
    }
    lanes[laneName].waiting.push(job);
    pump(laneName);
  });
}

/** Single native call as its own job (bearer store, plain store primitives). */
export function runKeyringOperation<T>(task: () => Promise<T> | T, signal?: AbortSignal, lane: KeyringLane = "native"): Promise<T> {
  return runKeyringJob({ lane, signal, earlyReject: true }, task);
}

/** True when credential jobs keyed by `key` are queued or in flight. */
export function hasPendingKeyringJobs(key: string, opts: { mutationsOnly?: boolean } = {}): boolean {
  const counts = pendingByKey.get(key);
  if (!counts) return false;
  return opts.mutationsOnly ? counts.mutations > 0 : counts.all > 0;
}
