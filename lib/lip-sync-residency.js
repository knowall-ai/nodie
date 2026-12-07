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
 * In-flight guard: busy() is true while Nod.ie can see a model call (a voice turn, a vision call).
 * The Unmute backend and its tools also call Ollama where Nod.ie cannot see them; for those Ollama
 * itself is the guard: keep_alive 0 on a model with a request in flight only marks it, and it unloads
 * when that request finishes (Ollama's scheduler, expireRunner). So waiting is about not making a
 * reply pay a reload, never about cutting one off; after idleWaitMs it goes ahead.
 *
 * A MuseTalk service without on-demand loading (health has no 'residency') is followed, never driven:
 * Ollama is not touched. `available` (what the renderer sees) is true only while MuseTalk is loaded and
 * wanted; until then her face uses the idle animation and speech is never held back for it.
 * Logs: lipsync.load / lipsync.unload (durationMs, status), lipsync.wait-idle, ollama.unload, ollama.reload.
 */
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

class LipSyncResidency {
    constructor({ want, service, llm = null, busy = () => false, log = () => {}, onAvailable = () => {}, timers = realTimers, unloadDelayMs = 60000, pollMs = 30000, idleWaitMs = 45000, idlePollMs = 500 }) {
        Object.assign(this, { want, service, llm, busy, log, onAvailable, timers, unloadDelayMs, pollMs, idleWaitMs, idlePollMs });
        this.available = false; this.loaded = null; this.managed = null; this.failures = 0; this.retryAt = 0; this.llmReloadPending = false;
        this.queue = Promise.resolve(); this.queued = new Set(); this.running = false; this.started = false; this.stopped = false;
        this.unloadTimer = null; this.retryTimer = null; this.pollTimer = null;
    }
    start() { if (this.started || this.stopped) return this; this.started = true; this.evaluate(); this.schedulePoll(); return this; }
    stop() {
        this.stopped = true;
        for (const timer of [this.unloadTimer, this.retryTimer, this.pollTimer]) if (timer) this.timers.clearTimeout(timer);
        this.unloadTimer = this.retryTimer = this.pollTimer = null;
    }
    /** Re-check after any change: presence, window mode, settings, a poll. */
    evaluate() {
        // Nothing moves before start(): main first checks which Ollama it may drive.
        if (!this.started || this.stopped) return;
        const w = this.want();
        if (w.wanted) {
            this.cancelUnload();
            if (this.loaded !== true || !this.available) this.enqueue('load');
            return;
        }
        if (this.loaded === false) {
            this.setAvailable(false);
            // MuseTalk is gone but the chat model could not be reloaded yet: try again after the backoff.
            if (this.llmReloadPending && !this.retryTimer && this.timers.now() >= this.retryAt) this.enqueue('unload');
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
            try { await (op === 'load' ? this.load() : this.unload()); }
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
            return { managed: this.managed, loaded: this.loaded, status: h.status };
        } catch { this.loaded = null; return null; }
    }
    async load() {
        if (!this.want().wanted) return;
        const now = this.timers.now();
        if (now < this.retryAt) { this.retryLater(this.retryAt - now); return; }
        const health = await this.health();
        if (!health) { this.setAvailable(false); this.failed('unreachable'); return; }
        // An older service is always loaded (or starting): follow it, never drive Ollama.
        if (!health.managed || health.loaded) { this.setAvailable(health.loaded); this.failures = 0; return; }
        await this.whenIdle('load');
        if (!this.want().wanted) return;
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
        if (this.want().wanted) this.setAvailable(true); else this.evaluate();
        // Load the chat model now into what is left, so the next reply does not pay for it.
        await this.llmWarm('lipsync-loaded');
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
            this.llmReloadPending = true;
        }
        this.loaded = false;
        if (!this.llmReloadPending) return;
        // Ollama keeps its old GPU/CPU split until it reloads: unload, then load it into the freed memory.
        // Warm only once the old copy is confirmed gone, or the warm-up would reuse it; otherwise retry later.
        await this.whenIdle('unload');
        if (this.want().wanted) return;
        if (!await this.llmUnload('lipsync-unload')) { this.failed('ollama-not-unloaded'); return; }
        this.llmReloadPending = false; this.failures = 0; this.retryAt = 0;
        await this.llmWarm('lipsync-unload');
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
    /** Wait until no model call Nod.ie can see is in flight, at most idleWaitMs. */
    async whenIdle(stage) {
        if (!this.llm || !this.busy()) return true;
        const started = this.timers.now();
        while (this.busy()) {
            if (this.timers.now() - started >= this.idleWaitMs) {
                this.log('info', 'lipsync.wait-idle', { stage, durationMs: this.timers.now() - started, status: 'timeout' });
                return false;
            }
            await new Promise(resolve => this.timers.setTimeout(resolve, this.idlePollMs));
        }
        this.log('info', 'lipsync.wait-idle', { stage, durationMs: this.timers.now() - started, status: 'idle' });
        return true;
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
            if (!this.running && !this.queued.size) {
                const health = await this.health();
                if (!health || !health.loaded) this.setAvailable(false);
                else if (this.want().wanted) this.setAvailable(true);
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
        await post('/api/generate', { model: tagged(model), keep_alive: keepAlive, stream: false }, 120000);
    }
    return { loaded, unload, warm };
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
function webLipSync({ getConfig, avatarEnabled = () => true, busy = () => false, log = () => {}, fetchImpl = fetch, onAvailable = () => {} }) {
    const url = getConfig('LOCAL_LIP_SYNC_URL');
    if (!url) return null;
    const mode = () => (getConfig('LIP_SYNC_MODE') === 'off' ? 'off' : 'always');
    const residency = new LipSyncResidency({
        want: () => lipSyncWanted({ mode: mode(), configured: true, avatarEnabled: avatarEnabled(), here: true, corner: false }),
        service: museTalkService({ url, fetchImpl }), busy, log, onAvailable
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

module.exports = { LipSyncResidency, chatModels, webLipSync, lipSyncWanted, museTalkService, ollamaResidency, trackedFetch, MODES, DEFAULT_MODE };
