// Lip sync on demand (lib/lip-sync-residency.js): presence transitions, hysteresis, the order of
// Ollama and MuseTalk on the GPU, the in-flight guard, failures, and the Ollama/MuseTalk clients.
const test = require('node:test');
const assert = require('node:assert/strict');
const { LipSyncResidency, lipSyncWanted, ollamaResidency, museTalkService, trackedFetch } = require('../../lib/lip-sync-residency');

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
function clock() {
    let now = 0, id = 0; const timers = new Map();
    return {
        now: () => now,
        setTimeout: (fn, ms) => { timers.set(++id, { at: now + ms, fn }); return id; },
        clearTimeout: timer => timers.delete(timer),
        pending: () => timers.size,
        async advance(ms) {
            const end = now + ms;
            await flush();
            for (;;) {
                const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!due) break;
                timers.delete(due[0]); now = due[1].at; due[1].fn(); await flush();
            }
            now = end; await flush();
        }
    };
}

function rig({ mode = 'screen', here = true, corner = false, avatarEnabled = true, managed = true, loaded = false, loadFails = 0, idleGapMs = 0 } = {}) {
    // idleGapMs 0: sequencing tests act on the first idle look; the gap tests ask for the real 2 s.
    const world = { mode, here, corner, avatarEnabled, busy: false };
    const steps = [], logs = [], seen = [];
    const timers = clock();
    const svc = { loaded, managed, reachable: true, loadFails, loadMs: 10000, unloadMs: 1000 };
    const service = {
        health: async () => { if (!svc.reachable) throw new Error('down'); return { status: svc.loaded ? 'ready' : 'unloaded', ...(svc.managed ? { residency: 'on-demand' } : {}), ...(svc.gpuFree !== undefined ? { gpu_free_mib: svc.gpuFree } : {}) }; },
        load: async () => { steps.push('musetalk.load'); await new Promise(r => timers.setTimeout(r, svc.loadMs)); if (svc.loadFails-- > 0) throw new Error('oom'); svc.loaded = true; return {}; },
        unload: async () => { steps.push('musetalk.unload'); await new Promise(r => timers.setTimeout(r, svc.unloadMs)); if (svc.unloadFails > 0) { svc.unloadFails--; throw new Error('stuck'); } svc.loaded = false; return {}; }
    };
    // svc.ollama: queue of outcomes for the next unloads ('unloaded' by default, 'pending' or 'throw').
    svc.ollama = [];
    const llm = { unload: async () => { steps.push('ollama.unload'); const outcome = svc.ollama.shift() || 'unloaded'; if (outcome === 'throw') throw new Error('down'); return { count: 1, status: outcome }; }, warm: async () => { steps.push('ollama.warm'); }, placement: async () => (svc.placement ? svc.placement() : { sizeMiB: 3321, vramMiB: 3321 }) };
    const residency = new LipSyncResidency({
        want: () => lipSyncWanted({ configured: true, ...world }), service, llm, busy: () => world.busy, timers, idleGapMs,
        log: (level, event, fields) => logs.push({ level, event, ...fields }),
        onAvailable: value => { seen.push(value); steps.push(`available.${value}`); }
    });
    return { world, steps, logs, seen, timers, svc, residency };
}

test('lipSyncWanted: on screen and full size only, unless always; off, face off and unconfigured never', () => {
    const base = { mode: 'screen', configured: true, avatarEnabled: true, here: true, corner: false };
    assert.deepEqual(lipSyncWanted(base), { wanted: true, code: 'on-screen' });
    assert.equal(lipSyncWanted({ ...base, here: false }).code, 'away');
    assert.equal(lipSyncWanted({ ...base, here: false }).immediate, false, 'presence uses the hysteresis delay');
    assert.equal(lipSyncWanted({ ...base, corner: true }).code, 'corner');
    assert.equal(lipSyncWanted({ ...base, here: false, mode: 'always' }).wanted, true);
    assert.equal(lipSyncWanted({ ...base, corner: true, mode: 'always' }).wanted, true);
    for (const [patch, code] of [[{ mode: 'off' }, 'setting-off'], [{ avatarEnabled: false }, 'face-off'], [{ configured: false }, 'not-configured']]) {
        const w = lipSyncWanted({ ...base, ...patch });
        assert.equal(w.wanted, false); assert.equal(w.code, code); assert.equal(w.immediate, true, `${code} unloads at once`);
    }
});

test('on screen: unloads the chat model, loads MuseTalk, then warms the chat model; logs durations', async () => {
    const h = rig();
    h.residency.start();
    await h.timers.advance(10000);
    assert.deepEqual(h.steps, ['ollama.unload', 'musetalk.load', 'ollama.warm', 'available.true']);
    const load = h.logs.find(l => l.event === 'lipsync.load');
    assert.equal(load.status, 'ready'); assert.equal(load.durationMs, 10000);
    assert.ok(h.logs.some(l => l.event === 'ollama.unload' && l.code === 'lipsync-load'));
    assert.ok(h.logs.some(l => l.event === 'ollama.reload' && l.code === 'lipsync-loaded'));
    h.residency.stop();
});

test('away: nothing for 60 s, then MuseTalk unloads first and the chat model reloads into the freed GPU', async () => {
    const h = rig({ loaded: true });
    h.residency.start(); await h.timers.advance(0);
    assert.deepEqual(h.steps, ['available.true'], 'already loaded: no GPU shuffling');
    h.steps.length = 0;
    h.world.here = false; h.residency.evaluate();
    await h.timers.advance(59000);
    assert.deepEqual(h.steps, [], 'hysteresis: still loaded after 59 s');
    await h.timers.advance(2000);
    assert.deepEqual(h.steps, ['available.false', 'musetalk.unload', 'ollama.unload', 'ollama.warm']);
    const unload = h.logs.find(l => l.event === 'lipsync.unload');
    assert.equal(unload.status, 'unloaded'); assert.equal(unload.durationMs, 1000);
    assert.ok(h.logs.some(l => l.event === 'ollama.reload' && l.code === 'lipsync-unload'));
    h.residency.stop();
});

test('flicking to another app and back within 60 s keeps MuseTalk loaded (no thrash)', async () => {
    const h = rig({ loaded: true });
    h.residency.start(); await h.timers.advance(0); h.steps.length = 0;
    for (let i = 0; i < 5; i++) {
        h.world.here = false; h.residency.evaluate(); await h.timers.advance(30000);
        h.world.here = true; h.residency.evaluate(); await h.timers.advance(1000);
    }
    await h.timers.advance(120000);
    assert.deepEqual(h.steps, []);
    h.residency.stop();
});

test('Sofa corner counts as not needed; back to full screen loads at once', async () => {
    const h = rig({ loaded: true });
    h.residency.start(); await h.timers.advance(0); h.steps.length = 0;
    h.world.corner = true; h.residency.evaluate(); await h.timers.advance(61000 + 1000);
    assert.deepEqual(h.steps, ['available.false', 'musetalk.unload', 'ollama.unload', 'ollama.warm']);
    h.steps.length = 0;
    h.world.corner = false; h.residency.evaluate(); await h.timers.advance(0);
    assert.deepEqual(h.steps, ['ollama.unload', 'musetalk.load'], 'loading starts immediately');
    await h.timers.advance(10000);
    assert.deepEqual(h.steps, ['ollama.unload', 'musetalk.load', 'ollama.warm', 'available.true']);
    h.residency.stop();
});

test('Settings: Off and face off unload at once; Always stays loaded while away', async () => {
    const h = rig({ loaded: true, mode: 'always', here: false });
    h.residency.start(); await h.timers.advance(120000);
    assert.equal(h.residency.available, true); assert.ok(!h.steps.includes('musetalk.unload'));
    h.world.mode = 'off'; h.residency.evaluate(); await h.timers.advance(1000);
    assert.ok(h.steps.includes('musetalk.unload'), 'Off unloads without waiting 60 s');
    const g = rig({ loaded: true });
    g.residency.start(); await g.timers.advance(0);
    g.world.avatarEnabled = false; g.residency.evaluate(); await g.timers.advance(1000);
    assert.ok(g.steps.includes('musetalk.unload'));
    h.residency.stop(); g.residency.stop();
});

test('in-flight guard: a long conversation defers the GPU reshuffle (never a 45 s block or a forced reload); it runs in the first real gap', async () => {
    const h = rig({ idleGapMs: 2000 });
    h.world.busy = true;
    h.residency.start(); await h.timers.advance(120000);
    assert.deepEqual(h.steps, [], 'nothing moves while she is mid-conversation, however long');
    assert.ok(h.logs.some(l => l.event === 'lipsync.deferred' && l.stage === 'load'));
    assert.ok(!h.logs.some(l => l.event === 'lipsync.wait-idle' && l.status === 'timeout'));
    assert.equal(h.residency.queued.size + (h.residency.running ? 1 : 0), 0, 'the queue is not held while deferred');
    h.world.busy = false; await h.timers.advance(1000);
    assert.deepEqual(h.steps, [], 'a moment of quiet is not yet a gap');
    await h.timers.advance(2000);
    assert.equal(h.steps[0], 'ollama.unload', 'loads in the first 2 s gap');
    assert.ok(h.logs.some(l => l.event === 'lipsync.wait-idle' && l.status === 'idle' && l.stage === 'load'));

    const g = rig({ loaded: true, idleGapMs: 2000 });
    g.residency.start(); await g.timers.advance(0); g.steps.length = 0;
    g.world.busy = true; g.world.here = false; g.residency.evaluate();
    await g.timers.advance(61000 + 1000);
    assert.deepEqual(g.steps, ['available.false', 'musetalk.unload'], 'MuseTalk goes, the chat model waits for the turn');
    await g.timers.advance(120000);
    assert.deepEqual(g.steps, ['available.false', 'musetalk.unload'], 'no reload in the middle of a conversation');
    g.world.busy = false; await g.timers.advance(4000);
    assert.deepEqual(g.steps.slice(2), ['ollama.unload', 'ollama.warm'], 'reloaded in the gap');
    h.residency.stop(); g.residency.stop();
});

test('coming back while unloading skips the chat-model reload and loads again', async () => {
    const h = rig({ loaded: true });
    h.residency.start(); await h.timers.advance(0); h.steps.length = 0;
    h.world.here = false; h.residency.evaluate(); await h.timers.advance(60000);
    assert.deepEqual(h.steps, ['available.false', 'musetalk.unload']);
    h.world.here = true; h.residency.evaluate();
    await h.timers.advance(11000);
    assert.deepEqual(h.steps, ['available.false', 'musetalk.unload', 'ollama.unload', 'musetalk.load', 'ollama.warm', 'available.true']);
    h.residency.stop();
});

test('a failed load (out of memory) gives the chat model the GPU back and retries with backoff', async () => {
    const h = rig({ loadFails: 1 });
    h.residency.start(); await h.timers.advance(10000);
    assert.deepEqual(h.steps, ['ollama.unload', 'musetalk.load', 'ollama.warm']);
    assert.equal(h.residency.available, false);
    assert.ok(h.logs.some(l => l.event === 'lipsync.load' && l.status === 'failed' && l.level === 'warn'));
    await h.timers.advance(29000);
    assert.equal(h.steps.length, 3, 'no retry before 30 s');
    await h.timers.advance(12000);
    assert.equal(h.residency.available, true, 'retried and loaded');
    h.residency.stop();
});

test('an older MuseTalk without on-demand loading is followed, and Ollama is never touched', async () => {
    const h = rig({ managed: false, loaded: true });
    h.residency.start(); await h.timers.advance(0);
    assert.equal(h.residency.available, true);
    h.world.here = false; h.residency.evaluate(); await h.timers.advance(120000);
    assert.equal(h.residency.available, false);
    assert.ok(!h.steps.some(step => step.startsWith('ollama') || step.startsWith('musetalk')));
    h.residency.stop();
});

test('the poll catches a MuseTalk restart (loaded again while she is away) and unloads it', async () => {
    const h = rig({ loaded: false, here: false });
    h.residency.start(); await h.timers.advance(61000);
    h.steps.length = 0;
    h.svc.loaded = true; // container restarted and preloaded
    await h.timers.advance(30000 + 60000 + 2000);
    assert.ok(h.steps.includes('musetalk.unload'));
    h.residency.stop();
});

test('an unreachable service leaves lip sync unavailable (speech goes on) and retries', async () => {
    const h = rig();
    h.svc.reachable = false;
    h.residency.start(); await h.timers.advance(1000);
    assert.equal(h.residency.available, false);
    assert.ok(!h.steps.includes('ollama.unload'), 'nothing is unloaded for a service that is down');
    h.svc.reachable = true; await h.timers.advance(40000);
    assert.equal(h.residency.available, true);
    h.residency.stop();
});

test('ollamaResidency: unloads only the configured models, waits until /api/ps drops them, then warms', async () => {
    const calls = []; let ps = [{ name: 'nodie-qwen3.5:9b' }, { name: 'other:7b' }], polls = 0;
    const fetchImpl = async (url, options = {}) => {
        const body = options.body ? JSON.parse(options.body) : null;
        calls.push([new URL(url).pathname, body]);
        if (url.endsWith('/api/ps')) { if (++polls >= 3) ps = ps.filter(m => m.name !== 'nodie-qwen3.5:9b'); return { ok: true, json: async () => ({ models: ps }) }; }
        return { ok: true, json: async () => ({ done: true }) };
    };
    const timers = clock();
    const llm = ollamaResidency({ url: 'http://127.0.0.1:11434', models: () => ['nodie-qwen3.5:9b'], fetchImpl, timers });
    const unloading = llm.unload();
    await timers.advance(2000);
    assert.deepEqual(await unloading, { count: 1, status: 'unloaded' });
    assert.deepEqual(calls.filter(([path]) => path === '/api/generate'), [['/api/generate', { model: 'nodie-qwen3.5:9b', keep_alive: 0 }]], 'other models are left alone');
    await llm.warm();
    assert.deepEqual(calls.at(-1), ['/api/generate', { model: 'nodie-qwen3.5:9b', keep_alive: '30m', stream: false, options: { num_ctx: 8192 } }], 'warmed at the context size turns use, so the first turn does not reload it');
    // An untagged model name matches Ollama's ':latest'.
    const bare = ollamaResidency({ url: 'http://127.0.0.1:11434', models: () => ['llama3'], fetchImpl: async () => ({ ok: true, json: async () => ({ models: [{ name: 'llama3:latest' }] }) }) });
    assert.deepEqual(await bare.loaded(), ['llama3:latest']);
    assert.throws(() => ollamaResidency({ url: 'file:///x', models: () => [] }), /Invalid Ollama endpoint/);
});

test('museTalkService and trackedFetch', async () => {
    const calls = [];
    const svc = museTalkService({ url: 'http://127.0.0.1:8768/', fetchImpl: async (url, options) => { calls.push([url, options.method]); return { ok: true, json: async () => ({ status: 'ready' }) }; } });
    await svc.health(); await svc.load(); await svc.unload();
    assert.deepEqual(calls, [['http://127.0.0.1:8768/health', 'GET'], ['http://127.0.0.1:8768/load', 'POST'], ['http://127.0.0.1:8768/unload', 'POST']]);
    await assert.rejects(museTalkService({ url: 'http://x', fetchImpl: async () => ({ ok: false, status: 503 }) }).load(), /503/);
    assert.throws(() => museTalkService({ url: 'http://user:pw@x' }), /Invalid/);
    let release; const tracked = trackedFetch(() => new Promise(resolve => { release = resolve; }));
    const call = tracked('http://x'); assert.equal(tracked.active(), 1);
    release({ ok: true }); await call; assert.equal(tracked.active(), 0);
});

test('nothing moves before start(): presence changes during the Ollama endpoint check are picked up at start', async () => {
    const h = rig();
    h.residency.evaluate(); await h.timers.advance(20000);
    assert.deepEqual(h.steps, []);
    h.residency.start(); await h.timers.advance(10000);
    assert.deepEqual(h.steps, ['ollama.unload', 'musetalk.load', 'ollama.warm', 'available.true']);
    h.residency.stop();
});

test('chatModels: every effective model is unloaded; only the active voice mode\'s model is warmed', async () => {
    const { chatModels } = require('../../lib/lip-sync-residency');
    const config = values => key => values[key];
    let m = chatModels({ getConfig: config({ KYUTAI_LLM_MODEL: 'qwen:9b', LOCAL_LLM_MODEL: 'llama3', LOCAL_VISION_MODEL: 'llava:7b' }), llmModel: 'qwen:9b', voiceMode: 'unmute' });
    assert.deepEqual(m.all, ['qwen:9b', 'llama3:latest', 'llava:7b']); assert.equal(m.warm, 'qwen:9b');
    m = chatModels({ getConfig: config({ KYUTAI_LLM_MODEL: 'qwen:9b', LOCAL_LLM_MODEL: 'llama3' }), llmModel: 'qwen:9b', voiceMode: 'local' });
    assert.deepEqual(m.all, ['qwen:9b', 'llama3:latest'], 'deduplicated'); assert.equal(m.warm, 'llama3:latest');
    m = chatModels({ getConfig: config({}), llmModel: undefined, voiceMode: 'unmute' });
    assert.deepEqual(m.all, ['nodie-qwen3.5:9b']);
    // The client unloads them all and warms only the active one.
    const posts = []; let ps = [{ name: 'qwen:9b' }, { name: 'llama3:latest' }];
    const fetchImpl = async (url, options = {}) => {
        if (url.endsWith('/api/ps')) return { ok: true, json: async () => ({ models: ps }) };
        const body = JSON.parse(options.body); posts.push(body);
        if (body.keep_alive === 0) ps = ps.filter(x => x.name !== body.model);
        return { ok: true, json: async () => ({ done: true }) };
    };
    const models = chatModels({ getConfig: config({ KYUTAI_LLM_MODEL: 'qwen:9b', LOCAL_LLM_MODEL: 'llama3' }), llmModel: 'qwen:9b', voiceMode: 'local' });
    const llm = ollamaResidency({ url: 'http://127.0.0.1:11434', models: () => models.all, warmModel: () => models.warm, fetchImpl });
    assert.deepEqual(await llm.unload(), { count: 2, status: 'unloaded' });
    await llm.warm();
    assert.deepEqual(posts, [{ model: 'qwen:9b', keep_alive: 0 }, { model: 'llama3:latest', keep_alive: 0 }, { model: 'llama3:latest', keep_alive: '30m', stream: false, options: { num_ctx: 8192 } }]);
});

test('MuseTalk loads only once the chat model is confirmed gone; pending or failed unloads retry with backoff', async () => {
    for (const outcome of ['pending', 'throw']) {
        const h = rig();
        h.svc.ollama.push(outcome);
        h.residency.start(); await h.timers.advance(20000);
        assert.deepEqual(h.steps, ['ollama.unload'], `${outcome}: MuseTalk is not loaded and nothing is warmed`);
        assert.equal(h.residency.available, false);
        assert.ok(h.logs.some(l => l.event === 'lipsync.load' && l.status === 'deferred'));
        await h.timers.advance(10000 + 10000);
        assert.deepEqual(h.steps, ['ollama.unload', 'ollama.unload', 'musetalk.load', 'ollama.warm', 'available.true'], `${outcome}: retried after 30 s`);
        h.residency.stop();
    }
});

test('after MuseTalk unloads, the chat model is warmed only once its old copy is confirmed gone', async () => {
    const h = rig({ loaded: true });
    h.residency.start(); await h.timers.advance(0); h.steps.length = 0;
    h.svc.ollama.push('pending');
    h.world.here = false; h.residency.evaluate(); await h.timers.advance(61000 + 1000);
    assert.deepEqual(h.steps, ['available.false', 'musetalk.unload', 'ollama.unload'], 'no warm-up onto the old allocation');
    await h.timers.advance(30000);
    assert.deepEqual(h.steps, ['available.false', 'musetalk.unload', 'ollama.unload', 'ollama.unload', 'ollama.warm'], 'retried, then warmed');
    assert.equal(h.residency.llmReloadPending, false);
    await h.timers.advance(300000);
    assert.equal(h.steps.filter(s => s === 'ollama.warm').length, 1, 'no further reloads once done');
    h.residency.stop();
});

test('web app: Always on unless LIP_SYNC_MODE=off; the server reports state and refuses renders while unloaded', async () => {
    const { webLipSync } = require('../../lib/lip-sync-residency');
    const http = require('node:http');
    const make = (values, calls) => webLipSync({ getConfig: key => values[key], fetchImpl: async (url, options = {}) => {
        const path = new URL(url).pathname; calls.push(`${options.method || 'GET'} ${path}`);
        if (path === '/health') return { ok: true, json: async () => ({ status: calls.includes('POST /load') ? 'ready' : 'unloaded', residency: 'on-demand' }) };
        // After MuseTalk loads and the model is warmed, /api/ps shows it entirely on the GPU (verified).
        if (path === '/api/ps') return { ok: true, json: async () => ({ models: calls.includes('POST /load') ? [{ name: 'nodie-qwen3.5:9b', size: 3321 * 2 ** 20, size_vram: 3321 * 2 ** 20 }] : [] }) };
        return { ok: true, json: async () => ({ done: true }) };
    } });
    assert.equal(webLipSync({ getConfig: () => undefined }), null, 'not configured: nothing');
    let calls = [];
    const always = make({ LOCAL_LIP_SYNC_URL: 'http://127.0.0.1:8768', OLLAMA_URL: 'http://127.0.0.1:11434' }, calls);
    for (let i = 0; i < 100 && !always.available; i++) await new Promise(r => setTimeout(r, 50)); // after the 2 s idle gap
    assert.equal(always.available, true, 'no presence in the browser: loaded straight away');
    assert.ok(calls.includes('POST /load'));
    always.stop();
    calls = [];
    const off = make({ LOCAL_LIP_SYNC_URL: 'http://127.0.0.1:8768', LIP_SYNC_MODE: 'off' }, calls);
    await new Promise(r => setTimeout(r, 100));
    assert.equal(off.available, false); assert.ok(!calls.includes('POST /load'), 'Off never loads it');
    off.stop();
    // The server: /lip/state for the bridge, and no render attempt while unavailable.
    const lipSync = { available: false, stop() {} };
    const server = require('../../lib/web-server').createServer({ config: { VOICE_MODE: 'unmute', getConfig: key => ({ LOCAL_LIP_SYNC_URL: 'http://127.0.0.1:1' })[key] }, lipSync });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port, origin = `http://127.0.0.1:${port}`;
    const post = (path, body = '') => new Promise((resolve, reject) => { const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { Origin: origin, 'Content-Type': 'audio/wav' } }, res => { let text = ''; res.on('data', c => text += c); res.on('end', () => resolve({ status: res.statusCode, text })); }); req.on('error', reject); req.end(body); });
    assert.deepEqual(JSON.parse((await post('/lip/state')).text), { available: false });
    assert.equal((await post('/lip/segment', Buffer.alloc(100))).status, 503);
    lipSync.available = true;
    assert.deepEqual(JSON.parse((await post('/lip/state')).text), { available: true });
    await new Promise(resolve => server.close(resolve));
    const bridge = require('node:fs').readFileSync('browser-bridge.js', 'utf8');
    assert.match(bridge, /lipSyncState: \(\) => post\('\/lip\/state'\)/); assert.match(bridge, /onLipSyncState:/);
});

// The chat model must never be starved (production: 3321 MiB model, only 2514 MiB on the GPU, 4.5 s replies).
test('after loading, a chat model pushed partly onto the CPU wins: MuseTalk unloads, the model reloads on the GPU, idle face for the visit', async () => {
    const h = rig();
    // /api/ps: on the CPU while MuseTalk is loaded, fully on the GPU once it is gone.
    h.svc.placement = () => (h.svc.loaded ? { sizeMiB: 3321, vramMiB: 2514 } : { sizeMiB: 3321, vramMiB: 3321 });
    h.residency.start(); await h.timers.advance(12000);
    assert.deepEqual(h.steps, ['ollama.unload', 'musetalk.load', 'ollama.warm', 'musetalk.unload', 'ollama.unload', 'ollama.warm']);
    assert.ok(!h.seen.includes(true), 'lip sync was never offered to the page');
    const yielded = h.logs.find(l => l.event === 'lipsync.yielded');
    assert.equal(yielded.code, 'llm-on-cpu'); assert.equal(yielded.count, 807);
    assert.ok(h.logs.some(l => l.event === 'ollama.reload' && l.code === 'lipsync-yield'));
    await h.timers.advance(300000);
    assert.equal(h.steps.filter(s => s === 'musetalk.load').length, 1, 'no second attempt during this visit');
    // Next visit: the fit check now knows the model's size; with too little free memory it is skipped up front.
    h.world.here = false; h.residency.evaluate(); await h.timers.advance(1000);
    h.svc.gpuFree = 4000; h.steps.length = 0;
    h.world.here = true; h.residency.evaluate(); await h.timers.advance(20000);
    assert.deepEqual(h.steps, [], 'no unload, no load: the model keeps the GPU');
    assert.ok(h.logs.some(l => l.event === 'lipsync.yielded' && l.code === 'no-room'));
    h.residency.stop();
});

test('before loading: MuseTalk loads only if it and the whole chat model fit in the GPU memory that would be free', async () => {
    const tight = rig();
    tight.svc.gpuFree = 3000; // free now; the model holds 3321 MiB: 6321 < 4500 + 3321 + 1024
    tight.svc.placement = () => ({ sizeMiB: 3321, vramMiB: 3321 });
    tight.residency.start(); await tight.timers.advance(20000);
    assert.deepEqual(tight.steps, [], 'skipped before touching Ollama');
    const skipped = tight.logs.find(l => l.event === 'lipsync.load');
    assert.equal(skipped.status, 'skipped'); assert.equal(skipped.code, 'no-room'); assert.equal(skipped.count, 2524);
    assert.equal(tight.residency.available, false);
    tight.residency.stop();

    const roomy = rig();
    roomy.svc.gpuFree = 6000; // 6000 + 3321 >= 8845
    roomy.svc.placement = () => ({ sizeMiB: 3321, vramMiB: 3321 });
    roomy.residency.start(); await roomy.timers.advance(10000);
    assert.deepEqual(roomy.steps, ['ollama.unload', 'musetalk.load', 'ollama.warm', 'available.true']);
    roomy.residency.stop();
});

test('ollamaResidency.placement reads size and size_vram for the active model from /api/ps', async () => {
    const ps = { models: [{ name: 'other:7b', size: 1, size_vram: 1 }, { name: 'nodie-qwen3.5:9b', size: 3321 * 2 ** 20, size_vram: 2514 * 2 ** 20 }] };
    const llm = ollamaResidency({ url: 'http://127.0.0.1:11434', models: () => ['nodie-qwen3.5:9b'], fetchImpl: async () => ({ ok: true, json: async () => ps }) });
    assert.deepEqual(await llm.placement(), { sizeMiB: 3321, vramMiB: 2514 });
    ps.models.pop();
    assert.equal(await llm.placement(), null, 'not loaded');
});

test('giving way: a failed MuseTalk unload is retried with backoff, and lip sync is never offered meanwhile', async () => {
    const h = rig();
    h.svc.placement = () => (h.svc.loaded ? { sizeMiB: 3321, vramMiB: 2514 } : { sizeMiB: 3321, vramMiB: 3321 });
    h.svc.unloadFails = 1;
    h.residency.start(); await h.timers.advance(12000);
    assert.deepEqual(h.steps, ['ollama.unload', 'musetalk.load', 'ollama.warm', 'musetalk.unload']);
    assert.ok(h.logs.some(l => l.event === 'lipsync.unload' && l.code === 'yield-unload-failed'));
    assert.equal(h.residency.yieldPending, true);
    // The health poll sees MuseTalk still loaded: it must not offer lip sync again.
    await h.timers.advance(29000);
    assert.ok(!h.seen.includes(true), 'never advertised while the yield is pending');
    await h.timers.advance(3000);
    assert.deepEqual(h.steps.slice(4), ['musetalk.unload', 'ollama.unload', 'ollama.warm'], 'retried after 30 s, then the model reloads onto the GPU');
    assert.equal(h.residency.yieldPending, false);
    assert.ok(!h.seen.includes(true));
    h.residency.stop();
});

test('giving way: the chat-model reload waits for a real idle gap (talking began during the load)', async () => {
    const h = rig();
    h.svc.placement = () => (h.svc.loaded ? { sizeMiB: 3321, vramMiB: 2514 } : { sizeMiB: 3321, vramMiB: 3321 });
    h.residency.start(); await h.timers.advance(5000);
    h.world.busy = true; // someone starts talking while MuseTalk loads
    await h.timers.advance(7000);
    assert.deepEqual(h.steps, ['ollama.unload', 'musetalk.load', 'ollama.warm', 'musetalk.unload'], 'MuseTalk goes, the model is not reloaded mid-conversation');
    assert.ok(h.logs.some(l => l.event === 'lipsync.deferred' && l.stage === 'reload'));
    await h.timers.advance(60000);
    assert.equal(h.steps.length, 4);
    h.world.busy = false; await h.timers.advance(4000);
    assert.deepEqual(h.steps.slice(4), ['ollama.unload', 'ollama.warm'], 'reloaded in the first gap');
    assert.ok(!h.seen.includes(true));
    h.residency.stop();
});

test('a pending yield is finished before anything else, even if she leaves and comes back in between', async () => {
    const h = rig();
    h.svc.placement = () => (h.svc.loaded ? { sizeMiB: 3321, vramMiB: 2514 } : { sizeMiB: 3321, vramMiB: 3321 });
    h.svc.unloadFails = 2;
    h.residency.start(); await h.timers.advance(12000);
    assert.equal(h.residency.yieldPending, true);
    // She leaves and comes back before the retry: a new visit must not load or offer the still-loaded MuseTalk.
    h.world.here = false; h.residency.evaluate(); await h.timers.advance(2000);
    h.world.here = true; h.residency.evaluate(); await h.timers.advance(2000);
    assert.equal(h.residency.yieldPending, true);
    assert.equal(h.steps.filter(s => s === 'musetalk.load').length, 1, 'no second load while the yield is pending');
    await h.timers.advance(120000);
    assert.equal(h.residency.yieldPending, false, 'the unload was retried until it succeeded');
    assert.equal(h.svc.loaded, false);
    assert.ok(!h.seen.includes(true), 'never offered');
    h.residency.stop();
});

test('unverified placement (warm-up or /api/ps failed): not offered, checked again after 5, 15 and 30 s, then gives way', async () => {
    const h = rig();
    h.svc.placement = () => { if (h.svc.loaded) throw new Error('/api/ps failed'); return { sizeMiB: 3321, vramMiB: 3321 }; };
    h.residency.start(); await h.timers.advance(10000);
    assert.ok(!h.seen.includes(true), 'not offered unverified');
    assert.ok(h.logs.some(l => l.event === 'lipsync.verify' && l.status === 'unverified'));
    assert.ok(!h.steps.includes('musetalk.unload'));
    await h.timers.advance(5000 + 15000 + 30000 + 2000);
    assert.ok(h.steps.includes('musetalk.unload'), 'still unverified after three checks: gives way');
    assert.ok(h.logs.some(l => l.event === 'lipsync.yielded' && l.code === 'unverified'));
    assert.ok(!h.seen.includes(true));
    h.residency.stop();

    const g = rig();
    let checks = 0;
    g.svc.placement = () => { if (g.svc.loaded && ++checks === 1) throw new Error('/api/ps failed'); return { sizeMiB: 3321, vramMiB: 3321 }; };
    g.residency.start(); await g.timers.advance(10000);
    assert.equal(g.residency.available, false);
    await g.timers.advance(6000);
    assert.equal(g.residency.available, true, 'verified on the second look: offered');
    assert.ok(!g.steps.includes('musetalk.unload'));
    g.residency.stop();
});

test('while lip sync is on, the health poll checks placement: a chat model found partly on the CPU makes lip sync give way', async () => {
    const h = rig();
    let reloadedOntoCpu = false;
    h.svc.placement = () => (reloadedOntoCpu && h.svc.loaded ? { sizeMiB: 3321, vramMiB: 2900 } : { sizeMiB: 3321, vramMiB: 3321 });
    h.residency.start(); await h.timers.advance(10000);
    assert.equal(h.residency.available, true);
    // Later Ollama reloads the model by itself (keep_alive expired) with MuseTalk resident: part of it lands on the CPU.
    reloadedOntoCpu = true;
    await h.timers.advance(30000 + 3000);
    assert.equal(h.residency.available, false);
    assert.ok(h.logs.some(l => l.event === 'lipsync.yielded' && l.code === 'llm-on-cpu' && l.count === 421));
    assert.equal(h.svc.loaded, false, 'MuseTalk unloaded');
    h.residency.stop();
});

test('an older MuseTalk without on-demand loading is only followed: the placement check never gives way or calls /unload', async () => {
    const h = rig({ managed: false, loaded: true });
    h.svc.placement = () => ({ sizeMiB: 3321, vramMiB: 2514 }); // chat model on the CPU: nothing Nod.ie can do here
    h.residency.start(); await h.timers.advance(0);
    assert.equal(h.residency.available, true);
    await h.timers.advance(5 * 30000 + 1000);
    assert.equal(h.residency.available, true, 'still followed');
    assert.ok(!h.steps.some(step => step.startsWith('musetalk') || step.startsWith('ollama')), 'no /unload, no Ollama');
    assert.ok(!h.logs.some(l => l.event === 'lipsync.yielded'));
    h.residency.stop();
});

test('MuseTalk already loaded but the chat model not loaded (keep_alive expired): warm it in an idle gap, then verify; never a needless yield', async () => {
    const h = rig({ loaded: true });
    h.svc.placement = () => (h.steps.includes('ollama.warm') ? { sizeMiB: 3321, vramMiB: 3321 } : null); // absent until warmed
    h.world.busy = true;
    h.residency.start(); await h.timers.advance(10000);
    assert.deepEqual(h.steps, [], 'not warmed mid-conversation');
    assert.equal(h.residency.available, false);
    h.world.busy = false; await h.timers.advance(4000);
    assert.deepEqual(h.steps, ['ollama.warm', 'available.true']);
    assert.ok(!h.logs.some(l => l.event === 'lipsync.verify' || l.event === 'lipsync.yielded'), 'absent is not unverified');
    h.residency.stop();
});

test('fit check: every model that will be unloaded (chat and vision) counts as reclaimable; only the active model is required', async () => {
    const { chatModels } = require('../../lib/lip-sync-residency');
    const MiB = 2 ** 20;
    const ps = { models: [{ name: 'nodie-qwen3.5:9b', size: 3321 * MiB, size_vram: 3321 * MiB }, { name: 'llava:7b', size: 2000 * MiB, size_vram: 2000 * MiB }, { name: 'unrelated:1b', size: 900 * MiB, size_vram: 900 * MiB }] };
    const models = chatModels({ getConfig: key => ({ LOCAL_VISION_MODEL: 'llava:7b' })[key], llmModel: 'nodie-qwen3.5:9b', voiceMode: 'unmute' });
    const llm = ollamaResidency({ url: 'http://127.0.0.1:11434', models: () => models.all, warmModel: () => models.warm, fetchImpl: async () => ({ ok: true, json: async () => ps }) });
    assert.equal(await llm.reclaimableMiB(), 5321, 'chat + vision, not the unrelated model');
    // Free 3600: chat only 6921 < 8845 (skipped before); chat + vision 8921 >= 8845 (fits).
    const h = rig();
    h.svc.gpuFree = 3600;
    h.svc.placement = () => ({ sizeMiB: 3321, vramMiB: 3321 });
    h.residency.llm.reclaimableMiB = async () => 5321;
    h.residency.start(); await h.timers.advance(10000);
    assert.ok(h.steps.includes('musetalk.load'), 'fits once the vision model is counted');
    assert.ok(!h.logs.some(l => l.code === 'no-room'));
    h.residency.stop();
    const g = rig();
    g.svc.gpuFree = 3600;
    g.svc.placement = () => ({ sizeMiB: 3321, vramMiB: 3321 });
    g.residency.llm.reclaimableMiB = async () => 3321; // only the chat model resident
    g.residency.start(); await g.timers.advance(10000);
    assert.ok(!g.steps.includes('musetalk.load'));
    assert.equal(g.logs.find(l => l.event === 'lipsync.load').count, 8845 - 6921);
    g.residency.stop();
});

test('the idle gap starts when the conversation ends: nothing moves for 2 s after it, then the load starts', async () => {
    const h = rig({ idleGapMs: 2000 });
    h.world.busy = true;
    h.residency.start(); await h.timers.advance(30000);
    h.world.busy = false;
    await h.timers.advance(1000);
    assert.deepEqual(h.steps, [], '1 s after the conversation: still waiting');
    await h.timers.advance(1000);
    assert.deepEqual(h.steps, [], 'the gap is measured from the first idle observation, not a stale busy time');
    await h.timers.advance(1000);
    assert.equal(h.steps[0], 'ollama.unload');
    h.residency.stop();
});

test('a conversation while lip sync is on is seen: after she leaves, the chat-model reload waits 2 s from the first idle sample', async () => {
    const h = rig({ idleGapMs: 2000 });
    h.residency.start(); await h.timers.advance(15000); // the load used the gap at 2 s
    assert.equal(h.residency.available, true);
    h.world.here = false; h.residency.evaluate(); h.steps.length = 0; // unload due at 75 s
    await h.timers.advance(1000);
    h.world.busy = true; // a conversation; only the health polls look at it
    await h.timers.advance(59500);
    h.world.busy = false; // ends at 75.5 s, while MuseTalk unloads (75-76 s)
    await h.timers.advance(500); // the reload takes the first idle sample at 76 s
    assert.deepEqual(h.steps, ['available.false', 'musetalk.unload'], 'no stale gap from the load or before the conversation');
    await h.timers.advance(1500);
    assert.deepEqual(h.steps, ['available.false', 'musetalk.unload'], 'still inside the fresh 2 s');
    await h.timers.advance(1000);
    assert.deepEqual(h.steps, ['available.false', 'musetalk.unload', 'ollama.unload', 'ollama.warm'], 'reloaded once 2 s of quiet were observed');
    h.residency.stop();
});

test('each transition needs its own gap: a gap used by one step is not reused by the next', async () => {
    const h = rig({ idleGapMs: 2000, here: false }); // nothing queued of its own
    h.residency.start();
    assert.equal(h.residency.idleNow('load'), false);
    await h.timers.advance(2000);
    assert.equal(h.residency.idleNow('load'), true);
    assert.equal(h.residency.idleNow('reload'), false, 'consumed');
    h.residency.stop();
});

test('a turn starting (or lip sync switched off) during the fit check stops the load before the chat model is touched', async () => {
    for (const change of ['busy', 'off']) {
        const h = rig({ idleGapMs: 2000 });
        h.svc.gpuFree = 10000;
        h.residency.llm.reclaimableMiB = async () => { if (change === 'busy') h.world.busy = true; else h.world.mode = 'off'; return 3321; };
        h.residency.start(); await h.timers.advance(10000);
        assert.deepEqual(h.steps, [], `${change}: neither the chat model nor MuseTalk moved`);
        if (change === 'busy') {
            h.residency.llm.reclaimableMiB = async () => 3321;
            h.world.busy = false; await h.timers.advance(4000);
            assert.equal(h.steps[0], 'ollama.unload', 'loads in the next real gap');
        }
        h.residency.stop();
    }
});

test('a MuseTalk restart (preloaded) during a yielded visit is unloaded again', async () => {
    const h = rig();
    h.svc.placement = () => ({ sizeMiB: 3321, vramMiB: 2514 }); // the chat model spills onto the CPU: give way
    h.residency.start(); await h.timers.advance(20000);
    assert.equal(h.residency.yielded, true); assert.equal(h.svc.loaded, false);
    h.svc.placement = null; h.steps.length = 0;
    h.svc.loaded = true; // the service restarted and preloaded its models
    await h.timers.advance(30000 + 2000);
    assert.ok(h.steps.includes('musetalk.unload'), 'given way again');
    assert.equal(h.svc.loaded, false); assert.equal(h.residency.available, false);
    assert.ok(h.logs.some(l => l.event === 'lipsync.yielded' && l.code === 'reloaded'));
    h.residency.stop();
});
