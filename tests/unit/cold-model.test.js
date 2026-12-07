// Unit-test fakes for the kit's transport are honoured only once this test module is loaded.
require('../../unmute-service/kit/testing.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { LocalVoice } = require('../../lib/local-voice');
const { CHAT_NUM_CTX } = require('../../lib/chat-context');

const wav = () => { const b = Buffer.alloc(44); b.write('RIFF'); return b; };
const haTool = { type: 'function', function: { name: 'control_home_device', parameters: { type: 'object', properties: {} } } };

/** Local voice whose Ollama reports `ps` from /api/ps; records every Ollama request in order. */
function localVoice({ homeAssistant, ps }) {
    const ollama = [], logs = [];
    const config = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://127.0.0.1:11434', LOCAL_LLM_MODEL: 'qwen3.5:9b', THINK_MODE: 'never' };
    const voice = new LocalVoice({ config: (k, d) => config[k] ?? d, logger: { write: (level, event, fields = {}) => logs.push({ level, event, ...fields }) }, homeAssistant, fetchImpl: async (url, options = {}) => {
        const p = new URL(url).pathname;
        if (p === '/api/ps') { ollama.push('ps'); if (ps instanceof Error) throw ps; return Response.json(ps); }
        if (p === '/api/generate') { ollama.push(['generate', JSON.parse(options.body)]); return Response.json({ done: true }); }
        if (p === '/api/chat') { ollama.push('chat'); return Response.json({ message: { tool_calls: [{ function: { name: 'respond_to_user', arguments: { reply: 'Model reply.' } } }] } }); }
        return new Response(wav());
    } });
    return { voice, ollama, logs, push: text => voice.converse(null, { text, pushToTalk: true, persist: false, speak: false, controls: false, history: [] }) };
}
// Assist (lib/home-assist.js) loads a cold model through ctx.warm before its intent check, then acts.
const skill = order => ({ tools: () => [haTool], handles: name => name === 'control_home_device', call: async () => '{}', assist: async (text, ctx) => { await ctx.warm(); order.push('home-assistant'); return { say: 'The lounge lights are off.' }; } });

test('the fast path loads a cold chat model, at the turn context size, before the 4 s intent check', async () => {
    const v = localVoice({ homeAssistant: skill([]), ps: { models: [] } });
    const order = v.ollama;
    v.voice.homeAssistant = skill(order);
    assert.equal((await v.push('Turn the lounge lights off.')).reply, 'The lounge lights are off.');
    assert.deepEqual(order, ['ps', ['generate', { model: 'qwen3.5:9b', keep_alive: '30m', stream: false, options: { num_ctx: CHAT_NUM_CTX } }], 'home-assistant']);
    assert.ok(v.logs.some(l => l.event === 'voice.stage' && l.stage === 'model-load'));
});

test('a warm model at the right context is not loaded again; one at another context is', async () => {
    const warm = localVoice({ ps: { models: [{ name: 'qwen3.5:9b', context_length: CHAT_NUM_CTX }] } });
    warm.voice.homeAssistant = skill(warm.ollama);
    await warm.push('lounge lights off');
    assert.deepEqual(warm.ollama, ['ps', 'home-assistant']);
    const older = localVoice({ ps: { models: [{ model: 'qwen3.5:9b', size: 1 }] } });
    older.voice.homeAssistant = skill(older.ollama);
    await older.push('lounge lights off');
    assert.deepEqual(older.ollama, ['ps', 'home-assistant'], 'an Ollama that does not report the context is taken as warm');
    const other = localVoice({ ps: { models: [{ name: 'qwen3.5:9b', context_length: 4096 }] } });
    other.voice.homeAssistant = skill(other.ollama);
    await other.push('lounge lights off');
    assert.equal(other.ollama[1][0], 'generate', 'loaded at another context: the first real request would reload it, so load it now');
    const down = localVoice({ ps: new Error('connect ECONNREFUSED') });
    down.voice.homeAssistant = skill(down.ollama);
    await down.push('lounge lights off');
    assert.deepEqual(down.ollama, ['ps', 'home-assistant'], 'the check still runs and fails closed by itself');
    assert.ok(down.logs.some(l => l.event === 'voice.model-load' && l.code === 'failed'));
});

/** A Home Assistant whose lights match "lounge lights" by name or by room. */
function fakeHomeAssistant(rows, areas) {
    const states = new Map(rows.map(([id, name]) => [id, { state: 'on', attributes: { friendly_name: name } }]));
    const services = [];
    const out = id => ({ entity_id: id, state: states.get(id).state, attributes: states.get(id).attributes, last_changed: new Date().toISOString() });
    const fetchImpl = async (url, options = {}) => {
        const p = new URL(url).pathname;
        if (p === '/api/states') return Response.json([...states.keys()].map(out));
        if (p === '/api/template') return Response.json(Object.entries(areas));
        if (p.startsWith('/api/states/')) return Response.json(out(p.split('/').pop()));
        const service = p.match(/^\/api\/services\/(\w+)\/(\w+)$/);
        if (service) { const body = JSON.parse(options.body); services.push(`${service[2]}:${body.entity_id}`); states.get(body.entity_id).state = service[2] === 'turn_off' ? 'off' : 'on'; return Response.json([]); }
        return new Response('', { status: 404 });
    };
    return { fetchImpl, services };
}

test('matchedBy states only what the match established: the whole room name, no such room, or mixed', async () => {
    const ha = require('../../unmute-service/home-assistant.cjs');
    for (const [rows, areas, target, expected] of [
        // "Dining Room" shares only "room" with the request: not the named room.
        [[['light.living_lamp', 'Living Lamp']], { 'light.living_lamp': 'Dining Room' }, 'living room lights', 'mixed'],
        [[['light.lamp', 'Lamp']], { 'light.lamp': 'Living Room' }, 'living room lights', 'room'],
        // The TV's case: no light is in any area, so "lounge" is only in a name.
        [[['light.lounge_lamp', 'Lounge Lamp']], {}, 'lounge lights', 'name'],
        // Lounge lights plus a "Lounge Lamp" in the bedroom: never vouched for as one room.
        [[['light.ceiling', 'Ceiling'], ['light.lounge_lamp', 'Lounge Lamp']], { 'light.ceiling': 'Lounge', 'light.lounge_lamp': 'Bedroom' }, 'lounge lights', 'mixed'],
        // A roomless "Lounge Lamp" while the Lounge room has devices of its own: not "no such room".
        [[['light.lounge_lamp', 'Lounge Lamp'], ['switch.tv', 'Lounge TV plug']], { 'switch.tv': 'Lounge' }, 'lounge lamp', 'mixed']
    ]) {
        const fake = fakeHomeAssistant(rows, areas);
        let shown;
        const client = new ha.HomeAssistant({ url: 'http://127.0.0.1:8123', token: 'synthetic-token-abcdefghijklmnopqrstuvwxyz', fetchImpl: fake.fetchImpl, sleep: async () => {} });
        const result = await client.control({ action: 'turn_off', target, all: true }, { authorize: async proposal => { shown = proposal; return false; } });
        assert.equal(result.status, 'not-authorized', target);
        assert.equal(shown.requested.matchedBy, expected, `${target} in ${JSON.stringify(areas)}`);
    }
});
