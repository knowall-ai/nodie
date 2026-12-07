/**
 * Lip sync on demand: MuseTalk holds ~4.4 GB of the shared GPU, which the chat model (Ollama) needs to
 * answer quickly. MuseTalk is loaded only while her lip-synced face can be seen, and the chat model is
 * reloaded around each change so it takes whatever the GPU has free (docs/LIP_SYNC.adoc).
 *
 * Needed (lipSyncWanted): lip sync configured, her face shown (AVATAR_ENABLED), and the Lip sync
 * setting is 'always', or 'screen' (the default) while she is on screen: presence here (window visible,
 * the TV launcher not in front) and not in Sofa's screen-in-screen corner, where the face is small
 * enough for the idle animation. 'off' never loads it.
 *
 * Hysteresis: needed loads at once; not needed unloads after unloadDelayMs (60 s), so flicking between
 * apps does not thrash. Turning lip sync or her face off in Settings unloads at once.
 *
 * GPU order. Ollama splits a model between GPU and CPU when it loads it, from the memory free then:
 *   load:   wait for no turn in flight -> unload the chat model (and wait until it is gone)
 *           -> load MuseTalk -> warm the chat model (it loads into what is left)
 *   unload: renderer stops asking for video -> unload MuseTalk -> wait for no turn in flight
 *           -> unload the chat model -> warm it (it now takes the freed memory)
 * Every step runs on one queue: a warm-up in progress must finish before the next unload, or Ollama
 * would finish loading the model after being asked to unload it.
 *
 * The chat model wins. Before loading, MuseTalk's size (museTalkMiB) plus the whole chat model plus a
 * margin must fit in the GPU memory free once the model gives its share back; otherwise lip sync is
 * skipped for this visit. After loading and warming, Ollama's /api/ps must show the model entirely on
 * the GPU (size_vram = size); if any of it went to the CPU, MuseTalk is unloaded again and the model
 * reloaded onto the GPU (lipsync.yielded). Either way her face uses the idle animation until she leaves.
 *
 * In-flight guard: no GPU reshuffle mid-conversation. busy() is true while Nod.ie can see a model call
 * (speech in the last 10 s, a reply being made or played, a local turn, a vision call); a step waits for
 * a real gap (idleGapMs with nothing in flight), deferred and re-checked every idlePollMs without holding
 * the queue, so it never times out into a reload in the middle of a conversation. The Unmute backend's
 * tools also call Ollama out of sight; for those Ollama itself is the guard: keep_alive 0 on a model with a
 * request in flight only marks it, and it unloads when that request finishes (Ollama's expireRunner).
 * A MuseTalk service without on-demand loading (health has no 'residency') is followed, never driven:
 * Ollama is not touched. `available` (what the renderer sees) is true only while MuseTalk is loaded and
 * wanted; until then her face uses the idle animation and speech is never held back for it.
 * Logs: lipsync.load / lipsync.unload (durationMs, status), lipsync.deferred, lipsync.wait-idle, lipsync.yielded
 * (count: MiB short or on the CPU), ollama.unload, ollama.reload, ollama.placement.
 */
const { CHAT_NUM_CTX } = require('./chat-context');
const MODES = ['always', 'screen', 'off'];
const DEFAULT_MODE = 'screen';

/** Is lip sync needed now? code says why; immediate means unload without the hysteresis delay. */
function lipSyncWanted({ mode = DEFAULT_MODE, configured, avatarEnabled, here, corner }) {
    if (!configured) return { wanted: false, code: 'not-configured', immediate: true };
    if (!avatarEnabled) return { wanted: false, code: 'face-off', immediate: true };
    if (mode === 'off') return { wanted: false, code: 'setting-off', immediate: true };
    if (mode === 'always') return { wanted: true, code: 'always' };
    if (!here) return { wanted: false, code: 'away', immediate: false };
    if (corner) return { wanted: false, code: 'corner', immediate: false };
    return { wanted: true, code: 'on-screen' };
}

const realTimers = { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: timer => clearTimeout(timer) };
const RETRY_MS = [30000, 60000, 120000, 300000];
const VERIFY_MS = [5000, 15000, 30000];
/** Any of the chat model on the CPU (beyond rounding)? Ollama's /api/ps: size_vram < size. */
const onCpu = placement => Boolean(placement) && placement.sizeMiB - placement.vramMiB > 32;

class LipSyncResidency {
    /**
     * museTalkMiB: GPU memory MuseTalk takes when loaded (measured ~4.4 GB); marginMiB: headroom kept for
     * Ollama's own context and compute buffers. idleGapMs: how long nothing must be in flight before the
     * GPU is reshuffled; idlePollMs: how often a deferred step looks again.
     */
    constructor({ want, service, llm = null, busy = () => false, log = () => {}, onAvailable = () => {}, timers = realTimers, unloadDelayMs = 60000, pollMs = 30000, idleGapMs = 2000, idlePollMs = 1000, museTalkMiB = 4500, marginMiB = 1024 }) {
        Object.assign(this, { want, service, llm, busy, log, onAvailable, timers, unloadDelayMs, pollMs, idleGapMs, idlePollMs, museTalkMiB, marginMiB });
        this.available = false; this.loaded = null; this.managed = null; this.failures = 0; this.retryAt = 0; this.llmReloadPending = false;
        // yielded: lip sync gave way to the chat model for this visit (it would not fit, or it pushed the model onto the CPU).
        this.yielded = false; this.yieldPending = false; this.verifyFailures = 0; this.idleSince = null; this.deferredSince = null; this.lastModelMiB = null; this.gpuFreeMiB = null;
        this.queue = Promise.resolve(); this.queued = new Set(); this.running = false; this.started = false; this.stopped = false;
        this.unloadTimer = null; this.retryTimer = null; this.pollTimer = null; this.idleTimer = null;
    }
    start() { if (this.started || this.stopped) return this; this.started = true; this.evaluate(); this.schedulePoll(); return this; }
    stop() {
        this.stopped = true;
        for (const timer of [this.unloadTimer, this.retryTimer, this.pollTimer, this.idleTimer]) if (timer) this.timers.clearTimeout(timer);
        this.unloadTimer = this.retryTimer = this.pollTimer = this.idleTimer = null;
    }
    /** Re-check after any change: presence, window mode, settings, a poll. */
    evaluate() {
        // Nothing moves before start(): main first checks which Ollama it may drive.
        if (!this.started || this.stopped) return;
        this.sampleBusy();
        const w = this.want();
        // MuseTalk is gone but the chat model has not been reloaded into the freed memory yet.
        const reloadDue = () => this.loaded === false && this.llmReloadPending && !this.retryTimer && !this.idleTimer && this.timers.now() >= this.retryAt;
        // Giving way is finished before anything else, whatever the visit: MuseTalk must come off the GPU
        // (retried with backoff) before it can be loaded or offered again.
        if (this.yieldPending) {
            this.setAvailable(false);
            if (!this.retryTimer && this.timers.now() >= this.retryAt) this.enqueue('yield');
            return;
        }
        if (w.wanted) {
            this.cancelUnload();
            // Gave way to the chat model: the idle avatar for the rest of this visit.
            if (this.yielded) {
                // The service came back loaded (a restart preloads it): give way again, or it would sit on
                // the GPU for the rest of the visit without being used.
                if (this.loaded === true && this.managed) { this.yieldPending = true; this.log('info', 'lipsync.yielded', { code: 'reloaded' }); this.evaluate(); return; }
                if (reloadDue()) this.enqueue('reload');
                return;
            }
            if (this.loaded !== true || !this.available) this.enqueue('load');
            return;
        }
        // Not needed: the visit is over, so the next one may try lip sync again.
        this.yielded = false;
        if (this.loaded === false) {
            this.setAvailable(false);
            if (reloadDue()) this.enqueue('reload');
            return;
        }
        if (w.immediate) { this.cancelUnload(); this.enqueue('unload'); return; }
        // Not needed for a moment is not a reason to unload yet: she may be back in a few seconds.
        if (!this.unloadTimer) this.unloadTimer = this.timers.setTimeout(() => { this.unloadTimer = null; if (!this.want().wanted) this.enqueue('unload'); }, this.unloadDelayMs);
    }
    cancelUnload() { if (this.unloadTimer) { this.timers.clearTimeout(this.unloadTimer); this.unloadTimer = null; } }
    setAvailable(value) {
        if (this.available === value) return;
        this.available = value;
        this.onAvailable(value);
    }
    enqueue(op) {
        if (this.queued.has(op) || this.stopped) return this.queue;
        this.queued.add(op);
        this.queue = this.queue.then(async () => {
            this.queued.delete(op);
            this.running = true;
            try { await (op === 'load' ? this.load() : op === 'unload' ? this.unload() : op === 'yield' ? this.finishYield() : op === 'check' ? this.check() : this.reloadLlm()); }
            catch { this.log('warn', `lipsync.${op}`, { status: 'failed', code: 'unexpected' }); }
            finally { this.running = false; }
        });
        return this.queue;
    }
    /** { managed, loaded, status } from the service, or null when it cannot be reached. */
    async health() {
        try {
            const h = await this.service.health();
            this.managed = h.residency === 'on-demand';
            this.loaded = h.status === 'ready';
            this.gpuFreeMiB = Number.isFinite(h.gpu_free_mib) ? h.gpu_free_mib : null;
            return { managed: this.managed, loaded: this.loaded, status: h.status, gpuFreeMiB: this.gpuFreeMiB };
        } catch { this.loaded = null; return null; }
    }
    async load() {
        if (!this.want().wanted || this.yielded || this.yieldPending) return;
        const now = this.timers.now();
        if (now < this.retryAt) { this.retryLater(this.retryAt - now); return; }
        const health = await this.health();
        if (!health) { this.setAvailable(false); this.failed('unreachable'); return; }
        // An older service is followed as it is; a loaded one is offered only once the chat model is verified on the GPU.
        if (!health.managed) { this.setAvailable(health.loaded); this.failures = 0; return; }
        if (health.loaded) { this.failures = 0; await this.verify(); return; }
        // Never reshuffle the GPU mid-conversation: wait for a real gap, without holding the queue.
        if (!this.idleNow('load')) return;
        if (!this.want().wanted) return;
        // Would MuseTalk and the whole chat model both fit? If not, the chat model keeps the GPU.
        if (!await this.fits()) return;
        // The fit check waited on Ollama: a turn may have started, or lip sync been switched off, meanwhile.
        if (!this.want().wanted) return;
        if (this.busy() && !this.idleNow('load')) return;
        // Make room first: the chat model gives back the GPU so MuseTalk can load. Only once it is confirmed
        // gone: a model still answering past the bound (or an unreachable Ollama) would leave no room.
        if (!await this.llmUnload('lipsync-load')) {
            this.log('info', 'lipsync.load', { status: 'deferred', code: 'ollama-not-unloaded' });
            this.failed('ollama-not-unloaded');
            return;
        }
        const started = this.timers.now();
        try {
            await this.service.load();
        } catch {
            this.loaded = false;
            this.log('warn', 'lipsync.load', { durationMs: this.timers.now() - started, status: 'failed', code: 'load-failed' });
            this.failed('load-failed');
            // Without lip sync the chat model can have the GPU back.
            await this.llmWarm('lipsync-load-failed');
            return;
        }
        this.loaded = true; this.failures = 0; this.retryAt = 0; this.llmReloadPending = false;
        this.log('info', 'lipsync.load', { durationMs: this.timers.now() - started, status: 'ready' });
        // Load the chat model now into what is left, so the next reply does not pay for it.
        await this.llmWarm('lipsync-loaded');
        // The chat model must stay entirely on the GPU: if any of it went to the CPU, lip sync gives way.
        await this.verify();
    }
    /**
     * Offer lip sync only once Ollama's /api/ps shows the chat model entirely on the GPU. Partly on the CPU:
     * give way. Unknown (warm-up or /api/ps failed): not offered, checked again after 5, 15 and 30 s, and
     * if it still cannot be verified, give way.
     */
    async verify() {
        if (!this.llm) { if (this.want().wanted) this.setAvailable(true); else this.evaluate(); return; }
        let placement = await this.llmPlacement();
        // The chat model is not loaded at all: load it (in a real idle gap) and look where it lands.
        if (placement?.absent) {
            if (!this.idleNow('verify')) { this.setAvailable(false); return; }
            await this.llmWarm('lipsync-verify');
            placement = await this.llmPlacement();
            if (placement?.absent) placement = null; // warmed but still not listed: unknown
        }
        if (onCpu(placement)) { this.verifyFailures = 0; await this.giveWay('llm-on-cpu', placement.sizeMiB - placement.vramMiB); return; }
        if (!placement) {
            this.setAvailable(false);
            if (this.verifyFailures >= VERIFY_MS.length) { this.verifyFailures = 0; await this.giveWay('unverified', 0); return; }
            const delay = VERIFY_MS[this.verifyFailures++];
            this.log('info', 'lipsync.verify', { status: 'unverified', count: this.verifyFailures });
            this.retryAt = this.timers.now() + delay; this.retryLater(delay);
            return;
        }
        this.verifyFailures = 0;
        if (this.want().wanted) this.setAvailable(true); else this.evaluate();
    }
    /** While lip sync is on (every health poll): if the chat model is ever found partly on the CPU, give way. */
    async check() {
        // An older service (no on-demand loading) is only followed: it cannot be unloaded, so never give way.
        if (!this.available || !this.llm || this.managed !== true) return;
        const placement = await this.llmPlacement();
        if (onCpu(placement)) await this.giveWay('llm-on-cpu', placement.sizeMiB - placement.vramMiB);
    }
    /** Before loading: device free (+ what the chat model gives back) must hold MuseTalk, the whole model and a margin. */
    async fits() {
        if (!this.llm || !Number.isFinite(this.gpuFreeMiB)) return true;
        const placement = await this.llmPlacement();
        const modelMiB = placement?.sizeMiB ?? this.lastModelMiB;
        if (!Number.isFinite(modelMiB)) return true; // unknown: the check after loading still protects the model
        // Reclaimable: every model llmUnload() will unload (chat, local and vision), not only the active one.
        let reclaimMiB = placement?.vramMiB ?? 0;
        if (this.llm.reclaimableMiB) { try { reclaimMiB = await this.llm.reclaimableMiB(); } catch {} }
        const available = this.gpuFreeMiB + reclaimMiB, needed = this.museTalkMiB + modelMiB + this.marginMiB;
        if (available >= needed) return true;
        this.log('info', 'lipsync.load', { status: 'skipped', code: 'no-room', count: needed - available });
        this.yielded = true;
        this.log('info', 'lipsync.yielded', { code: 'no-room', count: needed - available });
        return false;
    }
    /** Lip sync pushed the chat model partly onto the CPU: unload MuseTalk and reload the model fully on the GPU. */
    async giveWay(code, cpuMiB) {
        if (this.managed !== true) return;
        this.yielded = true; this.yieldPending = true;
        this.setAvailable(false);
        this.log('warn', 'lipsync.yielded', { code, count: cpuMiB });
        await this.finishYield();
    }
    /**
     * The owed half of giving way: unload MuseTalk (retried with backoff while it fails; lip sync is never
     * offered meanwhile), then leave the chat-model reload pending for the next real idle gap.
     */
    async finishYield() {
        if (!this.yieldPending) return;
        const started = this.timers.now();
        try { await this.service.unload(); }
        catch {
            this.log('warn', 'lipsync.unload', { durationMs: this.timers.now() - started, status: 'failed', code: 'yield-unload-failed' });
            this.failed('yield-unload-failed');
            return;
        }
        this.yieldPending = false; this.loaded = false; this.llmReloadPending = true; this.failures = 0; this.retryAt = 0;
        this.log('info', 'lipsync.unload', { durationMs: this.timers.now() - started, status: 'unloaded', code: 'yield' });
        // Someone may have started talking during the load or warm-up: reload only in a real gap.
        await this.reloadLlm();
    }
    async unload() {
        if (this.want().wanted) return;
        // The renderer stops asking for video before the model goes.
        this.setAvailable(false);
        const health = await this.health();
        if (!health || !health.managed) return;
        if (health.loaded || health.status === 'loading') {
            const started = this.timers.now();
            try {
                await this.service.unload();
            } catch {
                this.log('warn', 'lipsync.unload', { durationMs: this.timers.now() - started, status: 'failed', code: 'unload-failed' });
                return;
            }
            this.log('info', 'lipsync.unload', { durationMs: this.timers.now() - started, status: 'unloaded' });
            this.llmReloadPending = true; this.yieldPending = false;
        }
        this.loaded = false;
        if (this.llmReloadPending) await this.reloadLlm();
    }
    /**
     * Ollama keeps its old GPU/CPU split until it reloads: unload, then load it into the freed memory.
     * Only in a real idle gap (else deferred), and warm only once the old copy is confirmed gone, or the
     * warm-up would reuse it; otherwise retry later.
     */
    async reloadLlm() {
        if (!this.llmReloadPending || this.loaded !== false) return;
        // She came back before the reload: the next load unloads the model anyway, so skip this one.
        if (this.want().wanted && !this.yielded) return;
        if (!this.idleNow('reload')) return;
        if (!await this.llmUnload(this.yielded ? 'lipsync-yield' : 'lipsync-unload')) { this.failed('ollama-not-unloaded'); return; }
        this.llmReloadPending = false; this.failures = 0; this.retryAt = 0;
        await this.llmWarm(this.yielded ? 'lipsync-yield' : 'lipsync-unload');
        const placement = await this.llmPlacement();
        if (onCpu(placement)) this.log('warn', 'ollama.placement', { code: 'on-cpu', count: placement.sizeMiB - placement.vramMiB });
    }
    failed(code) {
        const delay = RETRY_MS[Math.min(this.failures, RETRY_MS.length - 1)];
        this.failures++;
        this.retryAt = this.timers.now() + delay;
        this.retryLater(delay, code);
    }
    retryLater(delay) {
        if (this.retryTimer || this.stopped) return;
        this.retryTimer = this.timers.setTimeout(() => { this.retryTimer = null; this.evaluate(); }, delay);
    }
    /**
     * Is there a real gap in the conversation (nothing Nod.ie can see in flight for idleGapMs)? If not, the
     * step is deferred, not waited for: the queue stays free and evaluate() runs again in idlePollMs.
     */
    /**
     * One look at what is in flight. The gap is measured from the first idle look; any busy one starts it
     * again. Called on every evaluate and health poll, and by main.js whenever a turn starts or ends.
     */
    sampleBusy() {
        const now = this.timers.now();
        if (this.busy()) this.idleSince = null;
        else if (this.idleSince === null) this.idleSince = now;
        return now;
    }
    idleNow(stage) {
        if (!this.llm) return true;
        const now = this.sampleBusy();
        if (this.idleSince !== null && now - this.idleSince >= this.idleGapMs) {
            if (this.deferredSince !== null) this.log('info', 'lipsync.wait-idle', { stage, durationMs: now - this.deferredSince, status: 'idle' });
            this.deferredSince = null;
            // Consumed: the next transition needs its own fresh gap, never one observed before it.
            this.idleSince = null;
            return true;
        }
        if (this.deferredSince === null) { this.deferredSince = now; this.log('info', 'lipsync.deferred', { stage, code: 'conversation' }); }
        if (!this.idleTimer && !this.stopped) this.idleTimer = this.timers.setTimeout(() => { this.idleTimer = null; this.evaluate(); }, this.idlePollMs);
        return false;
    }
    /** The warm chat model's { sizeMiB, vramMiB } from Ollama's /api/ps, { absent: true } when not loaded, null on error. */
    async llmPlacement() {
        if (!this.llm?.placement) return null;
        try {
            const placement = await this.llm.placement();
            if (placement && Number.isFinite(placement.sizeMiB)) this.lastModelMiB = placement.sizeMiB;
            // Not loaded (for example keep_alive expired) is a known state, distinct from an error (null).
            return placement || { absent: true };
        } catch { return null; }
    }
    /** True only when the chat models are confirmed gone from Ollama (or there is no Ollama to drive). */
    async llmUnload(code) {
        if (!this.llm) return true;
        const started = this.timers.now();
        try {
            const result = await this.llm.unload();
            const status = result?.status === 'unloaded' ? 'unloaded' : 'pending';
            this.log(status === 'unloaded' ? 'info' : 'warn', 'ollama.unload', { code, count: result?.count ?? 0, durationMs: this.timers.now() - started, status });
            return status === 'unloaded';
        } catch {
            this.log('warn', 'ollama.unload', { code, durationMs: this.timers.now() - started, status: 'failed' });
            return false;
        }
    }
    async llmWarm(code) {
        if (!this.llm) return;
        const started = this.timers.now();
        try {
            await this.llm.warm();
            this.log('info', 'ollama.reload', { code, durationMs: this.timers.now() - started, status: 'ready' });
        } catch { this.log('warn', 'ollama.reload', { code, durationMs: this.timers.now() - started, status: 'failed' }); }
    }
    /** Catch up with the service (a restart loads it again; a crash loses it). */
    schedulePoll() {
        if (this.stopped) return;
        this.pollTimer = this.timers.setTimeout(async () => {
            this.pollTimer = null;
            this.sampleBusy();
            if (!this.running && !this.queued.size) {
                const health = await this.health();
                // Never offered from here: only verify() offers lip sync, after checking the chat model.
                if (!health || !health.loaded) this.setAvailable(false);
                else if (this.available && this.managed) this.enqueue('check');
                this.evaluate();
            }
            this.schedulePoll();
        }, this.pollMs);
    }
}

/** The MuseTalk service's control endpoints (musetalk-service/neural_api.py). */
function museTalkService({ url, fetchImpl = fetch, loadTimeoutMs = 120000 }) {
    const endpoint = new URL(url);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('Invalid lip-sync endpoint');
    const base = endpoint.href.replace(/\/$/, '');
    const call = async (path, method, timeout) => {
        const response = await fetchImpl(base + path, { method, signal: AbortSignal.timeout(timeout) });
        if (!response.ok) throw new Error(`Lip-sync service ${response.status}`);
        return response.json();
    };
    return { health: () => call('/health', 'GET', 5000), load: () => call('/load', 'POST', loadTimeoutMs), unload: () => call('/unload', 'POST', 90000) };
}

const tagged = name => (name.includes(':') ? name : `${name}:latest`);
/**
 * Ollama residency for the chat model(s): unload every model in models() (keep_alive 0, then wait until
 * /api/ps no longer lists them, so the next load really starts fresh) and warm only warmModel(), the one
 * the active voice mode answers with (an empty generate that loads it, kept 30 min like the backend's
 * warm-up in unmute-service/ollama_warmup.py), so a model nobody is using is never loaded.
 */
function ollamaResidency({ url, models, warmModel = () => models()[0], fetchImpl = fetch, keepAlive = '30m', timers = realTimers, goneTimeoutMs = 20000, gonePollMs = 250 }) {
    const endpoint = new URL(url);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) throw new Error('Invalid Ollama endpoint');
    const base = endpoint.href.replace(/\/$/, '');
    const names = () => [...new Set(models().filter(Boolean).map(tagged))];
    const post = async (path, body, timeout) => {
        const response = await fetchImpl(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeout) });
        if (!response.ok) throw new Error(`Ollama ${response.status}`);
        return response.json();
    };
    async function loaded() {
        const response = await fetchImpl(base + '/api/ps', { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`Ollama ${response.status}`);
        const wanted = names();
        return ((await response.json()).models || []).map(model => tagged(String(model.name || model.model || ''))).filter(name => wanted.includes(name));
    }
    async function unload() {
        const present = await loaded();
        for (const model of present) await post('/api/generate', { model, keep_alive: 0 }, 10000);
        // A model still answering unloads when that request finishes; wait for it (bounded).
        const started = timers.now();
        while (present.length && (await loaded()).length) {
            if (timers.now() - started >= goneTimeoutMs) return { count: present.length, status: 'pending' };
            await new Promise(resolve => timers.setTimeout(resolve, gonePollMs));
        }
        return { count: present.length, status: 'unloaded' };
    }
    async function warm() {
        const model = warmModel();
        if (!model) return;
        // At the context size turns use: a warm-up at another size is reloaded by the first real request.
        await post('/api/generate', { model: tagged(model), keep_alive: keepAlive, stream: false, options: { num_ctx: CHAT_NUM_CTX } }, 120000);
    }
    /** Where the active chat model sits: { sizeMiB, vramMiB } from /api/ps (size vs size_vram), or null when not loaded. */
    async function placement() {
        const model = warmModel();
        if (!model) return null;
        const response = await fetchImpl(base + '/api/ps', { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`Ollama ${response.status}`);
        const entry = ((await response.json()).models || []).find(item => tagged(String(item.name || item.model || '')) === tagged(model));
        if (!entry || !Number.isFinite(entry.size) || !Number.isFinite(entry.size_vram)) return null;
        return { sizeMiB: Math.round(entry.size / 2 ** 20), vramMiB: Math.round(entry.size_vram / 2 ** 20) };
    }
    /** GPU memory (MiB) the models unload() would unload hold now: the sum of their size_vram in /api/ps. */
    async function reclaimableMiB() {
        const response = await fetchImpl(base + '/api/ps', { signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`Ollama ${response.status}`);
        const wanted = names();
        return Math.round(((await response.json()).models || []).filter(item => wanted.includes(tagged(String(item.name || item.model || '')))).reduce((sum, item) => sum + (Number.isFinite(item.size_vram) ? item.size_vram : 0), 0) / 2 ** 20);
    }
    return { loaded, unload, warm, placement, reclaimableMiB };
}

/** Count model calls Nod.ie makes herself (vision, intent), for the in-flight guard. */
function trackedFetch(fetchImpl = fetch) {
    let active = 0;
    const tracked = async (...args) => { active++; try { return await fetchImpl(...args); } finally { active--; } };
    tracked.active = () => active;
    return tracked;
}

/**
 * The Ollama models lip sync makes room for. Unmute answers with KYUTAI_LLM_MODEL/LLM_MODEL, local voice
 * with LOCAL_LLM_MODEL (or LLM_MODEL), vision with LOCAL_VISION_MODEL: all are unloaded before MuseTalk
 * loads; only the active voice mode's model is warmed again.
 */
function chatModels({ getConfig, llmModel, voiceMode, fallback = 'nodie-qwen3.5:9b' }) {
    const unmute = getConfig('KYUTAI_LLM_MODEL') || llmModel || fallback;
    const local = getConfig('LOCAL_LLM_MODEL') || llmModel || fallback;
    const vision = getConfig('LOCAL_VISION_MODEL') || llmModel || fallback;
    const all = [...new Set([unmute, local, vision].map(tagged))];
    return { all, warm: tagged(voiceMode === 'local' ? local : unmute) };
}

/**
 * The web app (lib/web-server.js) has no presence or window signals: lip sync there is Always on unless
 * LIP_SYNC_MODE=off (or the face is off). The same residency loads MuseTalk once and follows /health,
 * and drives Ollama under the same local-only rule as the desktop. Null when lip sync is not configured.
 */
/** Optional .env overrides: LIP_SYNC_GPU_MIB (MuseTalk's GPU memory) and LIP_SYNC_GPU_MARGIN_MIB (Ollama's headroom). */
function gpuBudget(getConfig) {
    const number = key => { const value = Number(getConfig(key)); return Number.isFinite(value) && value > 0 ? value : undefined; };
    return Object.fromEntries(Object.entries({ museTalkMiB: number('LIP_SYNC_GPU_MIB'), marginMiB: number('LIP_SYNC_GPU_MARGIN_MIB') }).filter(([, value]) => value !== undefined));
}
function webLipSync({ getConfig, avatarEnabled = () => true, busy = () => false, log = () => {}, fetchImpl = fetch, onAvailable = () => {} }) {
    const url = getConfig('LOCAL_LIP_SYNC_URL');
    if (!url) return null;
    const mode = () => (getConfig('LIP_SYNC_MODE') === 'off' ? 'off' : 'always');
    const residency = new LipSyncResidency({
        want: () => lipSyncWanted({ mode: mode(), configured: true, avatarEnabled: avatarEnabled(), here: true, corner: false }),
        service: museTalkService({ url, fetchImpl }), busy, log, onAvailable, ...gpuBudget(getConfig)
    });
    const ollamaUrl = getConfig('OLLAMA_URL') || 'http://127.0.0.1:11434';
    const { endpointRefusal, allowRemoteAi } = require('./ai-endpoints');
    endpointRefusal(ollamaUrl, { allowRemote: allowRemoteAi(getConfig) }).catch(() => 'bad-url').then(code => {
        if (code) log('info', 'lipsync.ollama-skipped', { code });
        else {
            const models = () => chatModels({ getConfig, llmModel: getConfig('LLM_MODEL'), voiceMode: getConfig('VOICE_MODE') });
            residency.llm = ollamaResidency({ url: ollamaUrl, models: () => models().all, warmModel: () => models().warm, fetchImpl });
        }
        residency.start();
    });
    return residency;
}

module.exports = { LipSyncResidency, chatModels, webLipSync, gpuBudget, lipSyncWanted, museTalkService, ollamaResidency, trackedFetch, MODES, DEFAULT_MODE };
