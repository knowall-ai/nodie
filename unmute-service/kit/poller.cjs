/**
 * A background poller for event sources (a camera, a feed): one run at a time, each inside its own
 * deadline, back-off after failures, and a health summary made of codes only, for Settings.
 *
 *   createPoller({ run, intervalMs, timeoutMs, backoff: { baseMs, maxMs }, onResult, onError, now, timers })
 *     run({ deadline, signal }) does one poll and returns anything; onResult receives it.
 *     A throw (or the deadline) counts as a failure: the next run waits baseMs * 2^(failures-1),
 *     capped at maxMs, instead of intervalMs.
 *   → { start(), stop(), poll() (one run now, for tests and "check now"), health() }
 *     health(): { state: 'idle' | 'ok' | 'failing' | 'stopped', failures, lastOkAt, lastCode, nextAt }
 */
const { deadline: makeDeadline } = require('./safe-fetch.cjs');

const CODE = /^[a-z][a-z0-9-]{0,39}$/;

function createPoller({ run, intervalMs = 60000, timeoutMs = 8000, backoff = {}, onResult = () => {}, onError = () => {}, now = Date.now, timers = { setTimeout, clearTimeout } } = {}) {
    if (typeof run !== 'function') throw new TypeError('createPoller needs run()');
    const { baseMs = Math.min(intervalMs, 30000), maxMs = 15 * 60 * 1000 } = backoff;
    const state = { state: 'idle', failures: 0, lastOkAt: null, lastCode: null, nextAt: null };
    let timer = null, running = null, stopped = true;

    const delay = () => state.failures ? Math.min(maxMs, baseMs * 2 ** (state.failures - 1)) : intervalMs;
    function schedule() {
        if (stopped) return;
        const wait = delay();
        state.nextAt = now() + wait;
        timer = timers.setTimeout(() => { timer = null; poll().finally(schedule); }, wait);
        timer?.unref?.();
    }
    function poll() {
        if (running) return running;
        const dl = makeDeadline(timeoutMs);
        running = (async () => {
            try {
                const result = await Promise.race([run({ deadline: dl, signal: dl.signal }), new Promise((_, reject) => dl.signal.addEventListener('abort', () => reject(dl.signal.reason), { once: true }))]);
                Object.assign(state, { state: 'ok', failures: 0, lastOkAt: now(), lastCode: null });
                try { onResult(result); } catch { /* a consumer's error is not a poll failure */ }
            } catch (error) {
                const code = CODE.test(String(error?.code || '')) ? error.code : 'failed';
                Object.assign(state, { state: 'failing', failures: state.failures + 1, lastCode: code });
                try { onError(code); } catch { /* ignore */ }
            } finally { dl.cancel(); running = null; }
        })();
        return running;
    }
    return {
        start() { if (!stopped) return; stopped = false; poll().finally(schedule); },
        stop() { stopped = true; if (timer) timers.clearTimeout(timer); timer = null; state.state = 'stopped'; state.nextAt = null; },
        poll,
        health: () => ({ ...state })
    };
}

module.exports = { createPoller };
