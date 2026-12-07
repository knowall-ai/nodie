/**
 * Run untrusted-input parsing (an iCalendar file, a feed) in a worker thread with a hard kill:
 * the worker is terminated at the deadline, its heap is capped, and only a structured-clone
 * result comes back. A parser that loops or explodes costs one worker, not the voice turn.
 *
 *   runWorker(modulePath, input, { timeoutMs = 3000, maxHeapMb = 64, signal })
 *     modulePath exports a function (input) => result (sync or async), run in a fresh worker.
 *   Resolves the result; rejects KitError 'timeout', 'aborted' or 'worker-failed' (never the
 *   parser's own message, which may quote the input).
 */
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { KitError } = require('./safe-fetch.cjs');

const ENTRY = `
const { parentPort, workerData } = require('node:worker_threads');
Promise.resolve().then(() => require(workerData.file)(workerData.input))
  .then(result => parentPort.postMessage({ ok: true, result }), () => parentPort.postMessage({ ok: false }));
`;

function runWorker(modulePath, input, { timeoutMs = 3000, maxHeapMb = 64, signal } = {}) {
    const file = path.resolve(modulePath);
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new KitError('aborted'));
        let done = false;
        const worker = new Worker(ENTRY, { eval: true, workerData: { file, input }, resourceLimits: { maxOldGenerationSizeMb: maxHeapMb, maxYoungGenerationSizeMb: Math.max(4, Math.round(maxHeapMb / 4)) }, stdout: true, stderr: true });
        const finish = (fn, value) => {
            if (done) return; done = true;
            clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort);
            worker.terminate().catch(() => {});
            fn(value);
        };
        const onAbort = () => finish(reject, new KitError('aborted'));
        const timer = setTimeout(() => finish(reject, new KitError('timeout')), timeoutMs);
        signal?.addEventListener?.('abort', onAbort, { once: true });
        worker.on('message', message => message?.ok ? finish(resolve, message.result) : finish(reject, new KitError('worker-failed')));
        worker.on('error', () => finish(reject, new KitError('worker-failed')));
        worker.on('exit', () => finish(reject, new KitError('worker-failed')));
    });
}

module.exports = { runWorker };
