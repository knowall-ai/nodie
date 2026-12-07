/**
 * Her unprompted lines, with the real exchange:
 *   assistant (unprompted): "Hi there. Is anyone watching anything on the TV right now?"
 *   user:                   "No, can't you tell?"
 * Local voice reads saved turns (lib/conversation-history.js modelTurns); Unmute mode relays the TV
 * report and clock before she speaks first (modules/now-playing-relay.js). The backend side is
 * tests/test_opener_context.py.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { ConversationHistory, modelTurns, UNPROMPTED_MARKER } = require('../../lib/conversation-history');
const { LocalVoice } = require('../../lib/local-voice');
const NowPlayingRelay = require('../../modules/now-playing-relay');

const OPENER = 'Hi there. Is anyone watching anything on the TV right now?';
const ANSWER = "No, can't you tell?";
const at = seconds => new Date(Date.UTC(2026, 11, 7, 13, 0, seconds)).toISOString();

test('python and JS use the same unprompted marker', async () => {
    const source = await fs.readFile(path.join(__dirname, '../../unmute-service/opener_context.py'), 'utf8');
    const quoted = source.match(/UNPROMPTED_MARKER = \(([^)]*)\)/)[1];
    assert.equal(quoted.split('\n').map(line => line.trim().replace(/^'|'$/g, '')).join(''), UNPROMPTED_MARKER);
});

test('an unprompted line keeps its own message, behind the marker, not after her previous reply', () => {
    const turns = [
        { role: 'user', content: 'What time is it?', at: at(0) }, { role: 'assistant', content: "It's one o'clock.", at: at(1) },
        { role: 'assistant', content: OPENER, at: at(913) }, { role: 'user', content: ANSWER, at: at(931) }
    ];
    assert.deepEqual(modelTurns(turns), [
        { role: 'user', content: 'What time is it?' }, { role: 'assistant', content: "It's one o'clock." },
        { role: 'user', content: UNPROMPTED_MARKER }, { role: 'assistant', content: OPENER }, { role: 'user', content: ANSWER }
    ]);
    // A greeting that starts the saved history is unprompted too; extra stored fields never reach the model.
    assert.deepEqual(modelTurns([{ id: 'a', role: 'assistant', content: OPENER, at: at(0), words: [] }]), [{ role: 'user', content: UNPROMPTED_MARKER }, { role: 'assistant', content: OPENER }]);
});

test('replies, quick tool follow-ups and the limit are not mistaken for unprompted lines', () => {
    const pairs = Array.from({ length: 8 }, (_, i) => [{ role: 'user', content: 'q' + i }, { role: 'assistant', content: 'a' + i }]).flat();
    assert.deepEqual(modelTurns(pairs, 12), pairs.slice(-12));
    // Unmute's tool reply follows its short first reply within seconds: the same answer.
    const tool = [{ role: 'user', content: 'Weather?', at: at(0) }, { role: 'assistant', content: 'Let me check.', at: at(1) }, { role: 'assistant', content: 'Sunny.', at: at(4) }];
    assert.equal(modelTurns(tool).some(m => m.content === UNPROMPTED_MARKER), false);
    // The cut-off point never makes a reply look unprompted.
    assert.equal(modelTurns(pairs, 3).some(m => m.content === UNPROMPTED_MARKER), false);
});

test('local voice sends the saved unprompted greeting right before the answer to it', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nodie-unprompted-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const store = new ConversationHistory(path.join(dir, 'local.json'));
    const { epoch } = await store.load();
    // Unmute's streaming transcript saved her greeting, with no user turn before it.
    await store.upsert(epoch, { id: 'greeting', role: 'assistant', content: OPENER });
    const values = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'test-model' };
    const chats = [], wav = Buffer.alloc(44); wav.write('RIFF');
    const voice = new LocalVoice({ config: (key, fallback) => values[key] || fallback, historyStore: store, fetchImpl: async (url, options) => {
        if (url.includes('transcriptions')) return Response.json({ text: ANSWER });
        if (url.includes('/api/chat')) { chats.push(JSON.parse(options.body)); return Response.json({ message: { content: "Fair point, nothing's on. Fancy a film?" } }); }
        return new Response(wav);
    } });
    await voice.converse(new Uint8Array(200));
    const messages = chats[0].messages;
    const answer = messages.findLastIndex(m => m.role === 'user' && m.content === ANSWER);
    const greeting = messages.findIndex(m => m.role === 'assistant' && m.content === OPENER);
    assert.ok(greeting > 0 && greeting < answer, 'her greeting is in the history the model sees, before the answer');
    assert.deepEqual(messages[greeting - 1], { role: 'user', content: UNPROMPTED_MARKER });
    // Only reference data (diagnostics, memory) may sit between her line and the answer, never another turn.
    assert.ok(messages.slice(greeting + 1, answer).every(m => m.role === 'user' && /untrusted|Reference memory/i.test(m.content)));
});

test('relay refresh sends the TV report and a fixed-form local clock at once, ignoring the throttle', async () => {
    const sent = []; let now = new Date(2026, 11, 6, 13, 15).getTime();
    global.window = { nodie: { nowPlaying: async () => ({ state: 'reported', screen: 'home', media: [] }) } };
    try {
        const renderer = { state: { wsHandler: { send: m => sent.push(m) } } };
        const relay = new NowPlayingRelay(renderer, { now: () => now });
        await relay.event({ type: 'response.created' });
        await relay.refresh();
        assert.equal(sent.length, 2);
        assert.equal(sent[1].session.nodie_local_time, 'Sunday 13:15 (afternoon)');
        assert.match(sent[1].session.now_playing, /"screen":"home"/);
        assert.match(sent[1].session.nodie_local_time, /^[A-Z][a-z]{2,8} [0-2]\d:[0-5]\d \((?:morning|afternoon|evening|night)\)$/);
        for (const [hour, part] of [[4, 'night'], [5, 'morning'], [12, 'afternoon'], [17, 'evening'], [22, 'night']]) assert.match(NowPlayingRelay.localTime(new Date(2026, 11, 7, hour)), new RegExp(`\\(${part}\\)$`));
        renderer.localVoice = {};
        await relay.refresh();
        assert.equal(sent.length, 2);
    } finally { delete global.window; }
});
