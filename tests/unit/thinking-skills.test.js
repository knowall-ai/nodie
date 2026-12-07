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
const { requiresWeather, fetchesWeather, weatherPeriod } = require('../../lib/weather');

const fn = name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } });
const config = (k, f) => ({ LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'test-model', THINK_MODE: 'auto' })[k] ?? f;
const wav = Buffer.alloc(44); wav.write('RIFF');

/** Runs one turn and returns the arguments local voice gave thinking.plan. */
async function planFor(t, { text, history = [], home = true, logs = false }) {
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
    voice.weather = async () => ({ status: 'ok', summary: 'Dry.' });
    voice.history = history.map(m => ({ ...m }));
    await voice.converse(new Uint8Array(200)).catch(() => {});
    return { input: seen[0], voice };
}

/**
 * Master's flags, by name (f04d7ba lib/local-voice.js), for the same turn: the weather term
 * (a weather question with no forecast fetched up front) and the joined topic when the turn
 * answers her own question. None of these turns asks for node, Docker, server or now-playing data.
 */
function masterFlags(text, history, { home }) {
    const weatherTurn = requiresWeather(text, history), mediaTurn = requiresMedia(text, history), downloadsTurn = requiresDownloads(text, history);
    const mediaClaims = mediaTurn && requiresMedia(text, []) && !/\b(weather|forecast)\b/i.test(text);
    const weatherWhen = weatherTurn && !mediaClaims && fetchesWeather(text, history) ? weatherPeriod(text) : null;
    const previousAssistant = history.filter(m => m.role === 'assistant').at(-1)?.content || '';
    const answering = thinking.answersQuestion(text, previousAssistant);
    const topic = answering ? `${history.filter(m => m.role === 'user').at(-1)?.content || ''} ${text}` : text;
    return { deepSkill: home && thinking.HOME_TOPIC.test(topic), skill: mediaTurn || downloadsTurn || Boolean(weatherTurn && !weatherWhen) };
}

const asked = (user, assistant) => [{ role: 'user', content: user }, { role: 'assistant', content: assistant }];
const TURNS = [
    ['Nodie, have we got Inception?'],
    ['Nodie, what films have we got?'],
    ['Nodie, turn on the kitchen lights'],
    ['Nodie, is the heating on?'],
    ['Nodie, how are my downloads doing?'],
    ['Nodie, play some music in the lounge'],
    ['Nodie, hello'],
    // Weather: fetched up front (not a skill turn), and a weather question that is not fetched.
    ['Nodie, will it rain tomorrow?'],
    ['Nodie, is it nice weather for watching a film outside?'],
    // Answering her own question: the topic is the request before it plus the answer.
    ['The kitchen one.', asked('Nodie, turn on the light', 'Which light?')],
    ['The new one.', asked('Nodie, put on a film', 'Which one?')],
    ['Tomorrow.', asked('Nodie, what will the weather be like?', 'Today or tomorrow?')]
];
for (const [text, history = []] of TURNS) {
    for (const home of [true, false]) {
        test(`plans as master did: "${text}"${history.length ? ' (answering)' : ''} (Home Assistant ${home ? 'set up' : 'not set up'})`, async t => {
            const { input } = await planFor(t, { text, history, home });
            assert.ok(input, 'a plan was made');
            const expected = masterFlags(text, history, { home });
            assert.equal(input.deepSkill, expected.deepSkill, 'deepSkill');
            assert.equal(input.skill, expected.skill, 'skill');
        });
    }
}

test('the cases cover every flag value, so a constant flag cannot pass', () => {
    const flags = TURNS.flatMap(([text, history = []]) => [true, false].map(home => masterFlags(text, history, { home })));
    for (const key of ['deepSkill', 'skill']) assert.deepEqual([...new Set(flags.map(f => f[key]))].sort(), [false, true], key);
    const weatherSkill = TURNS.some(([text, history = []]) => requiresWeather(text, history) && !requiresMedia(text, history) && masterFlags(text, history, { home: false }).skill);
    assert.ok(weatherSkill, 'a weather-only skill turn is covered');
    assert.ok(TURNS.some(([text, history = []]) => history.length && masterFlags(text, history, { home: true }).deepSkill && !thinking.HOME_TOPIC.test(text)), 'an answering turn whose deep plan comes from the joined topic');
});
