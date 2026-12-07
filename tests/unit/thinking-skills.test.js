/**
 * The thinking plan's skill flags come from the connection manifests (local.topic, local.deep)
 * instead of named skills. These turns must plan exactly as master planned them by name:
 *   deepSkill = Home Assistant has tools && HOME_TOPIC matches the topic
 *   skill     = a Jellyfin turn || a downloads turn || a weather question without a fetched forecast
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const thinking = require('../../lib/thinking');
const { LocalVoice } = require('../../lib/local-voice');
const { requiresMedia } = require('../../lib/jellyfin');
const { requiresDownloads } = require('../../lib/downloads');

const fn = name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } });
const config = (k, f) => ({ LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'test-model', THINK_MODE: 'auto' })[k] ?? f;
const wav = Buffer.alloc(44); wav.write('RIFF');

/** Runs one turn and returns the arguments local voice gave thinking.plan. */
async function planFor(t, { text, home = true, logs = false }) {
    const seen = [];
    const original = thinking.plan;
    thinking.plan = input => { seen.push(input); return original(input); };
    t.after(() => { thinking.plan = original; });
    const skill = names => ({ tools: names.map(fn), handles: name => names.includes(name), call: async () => ({ status: 'ok' }) });
    const homeAssistant = { tools: () => home ? [fn('get_home_status')] : [], handles: name => name === 'get_home_status', call: async () => '{}', client: () => null };
    const voice = new LocalVoice({ config, jellyfin: skill(['search_library']), downloads: skill(['get_downloads']), homeAssistant, sofaScreen: null,
        nodeSnapshot: async () => ({}), dockerStatus: async () => ({}), nowPlaying: async () => ({ state: 'idle' }), serverHealth: async () => (logs ? { logs: 'x' } : {}),
        fetchImpl: async (url, options) => {
            if (url.includes('transcriptions')) return Response.json({ text });
            if (url.includes('/api/show')) return Response.json({ capabilities: ['tools'] });
            if (url.includes('/api/chat')) return Response.json({ message: { tool_calls: [{ function: { name: 'respond_to_user', arguments: { reply: 'OK.' } } }] } });
            return new Response(wav);
        } });
    await voice.converse(new Uint8Array(200)).catch(() => {});
    return { input: seen[0], voice };
}

/** Master's flags, by name (f04d7ba lib/local-voice.js), for the same turn. */
function masterFlags(text, { home }) {
    const mediaTurn = requiresMedia(text, []), downloadsTurn = requiresDownloads(text, []);
    return { deepSkill: home && thinking.HOME_TOPIC.test(text), skill: mediaTurn || downloadsTurn };
}

for (const [text, home] of [
    ['Nodie, have we got Inception?', true],
    ['Nodie, what films have we got?', false],
    ['Nodie, turn on the kitchen lights', true],
    ['Nodie, turn on the kitchen lights', false],
    ['Nodie, is the heating on?', true],
    ['Nodie, how are my downloads doing?', true],
    ['Nodie, play some music in the lounge', true],
    ['Nodie, hello', true]
]) {
    test(`plans as master did: "${text}" (Home Assistant ${home ? 'set up' : 'not set up'})`, async t => {
        const { input } = await planFor(t, { text, home });
        assert.ok(input, 'a plan was made');
        const expected = masterFlags(text, { home });
        assert.equal(input.deepSkill, expected.deepSkill, 'deepSkill');
        assert.equal(input.skill, expected.skill, 'skill');
    });
}
