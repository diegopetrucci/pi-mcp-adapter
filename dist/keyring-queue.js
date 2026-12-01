const lanes = {
    "native": { waiting: [], running: false },
    "encrypted-file": { waiting: [], running: false },
};
const pendingByKey = new Map();
function abortReason(signal) {
    return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}
function track(job, delta) {
    const key = job.options.key;
    if (key === undefined)
        return;
    const counts = pendingByKey.get(key) ?? { all: 0, mutations: 0 };
    counts.all += delta;
    if (job.options.mutates)
        counts.mutations += delta;
    if (counts.all <= 0)
        pendingByKey.delete(key);
    else
        pendingByKey.set(key, counts);
}
function settle(job, outcome) {
    if (job.settled)
        return;
    job.settled = true;
    const { resolve, reject } = job;
    job.task = undefined; // drop closure + captured payloads
    job.resolve = undefined;
    job.reject = undefined;
    if (job.onAbort)
        job.options.signal?.removeEventListener("abort", job.onAbort);
    job.onAbort = undefined;
    if (outcome.ok)
        resolve?.(outcome.value);
    else
        reject?.(outcome.error);
}
async function execute(laneName, job) {
    const lane = lanes[laneName];
    try {
        const signal = job.options.signal;
        if (signal?.aborted)
            throw abortReason(signal);
        job.options.preflight?.();
        const task = job.task;
        if (!task)
            return;
        settle(job, { ok: true, value: await task() });
    }
    catch (error) {
        settle(job, { ok: false, error });
    }
    finally {
        track(job, -1);
        lane.running = false;
        pump(laneName);
    }
}
function pump(laneName) {
    const lane = lanes[laneName];
    if (lane.running)
        return;
    const job = lane.waiting.shift();
    if (!job)
        return;
    lane.running = true;
    // Without earlyReject a started job outlives its abort signal.
    if (!job.options.earlyReject && job.onAbort) {
        job.options.signal?.removeEventListener("abort", job.onAbort);
        job.onAbort = undefined;
    }
    void execute(laneName, job);
}
export function runKeyringJob(options, task) {
    const signal = options.signal;
    if (signal?.aborted)
        return Promise.reject(abortReason(signal));
    const laneName = options.lane ?? "native";
    return new Promise((resolve, reject) => {
        const job = { task, resolve, reject, options, onAbort: undefined, settled: false };
        track(job, 1);
        if (signal) {
            job.onAbort = () => {
                const waiting = lanes[laneName].waiting;
                const index = waiting.indexOf(job);
                if (index !== -1) {
                    waiting.splice(index, 1);
                    track(job, -1);
                    settle(job, { ok: false, error: abortReason(signal) });
                }
                else if (options.earlyReject) {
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
export function runKeyringOperation(task, signal, lane = "native") {
    return runKeyringJob({ lane, signal, earlyReject: true }, task);
}
/** True when credential jobs keyed by `key` are queued or in flight. */
export function hasPendingKeyringJobs(key, opts = {}) {
    const counts = pendingByKey.get(key);
    if (!counts)
        return false;
    return opts.mutationsOnly ? counts.mutations > 0 : counts.all > 0;
}
//# sourceMappingURL=keyring-queue.js.map