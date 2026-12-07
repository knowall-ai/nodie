const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { addressed, localTurnGate, replyEnd, repeatsPrevious, turnLogFields, REPEAT_FALLBACK } = require('../../lib/audio-gate');
const { Logger } = require('../../lib/logger');
const { LocalVoice } = require('../../lib/local-voice');
const Transcript = require('../../modules/streaming-transcript');
const { SpokenControls } = require('../../modules/spoken-controls');
const NowPlayingRelay = require('../../modules/now-playing-relay');

const PLAYING = { state: 'reported', media: [{ state: 'playing', title: 'Synthetic' }] };
const config = key => ({ LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'test-model' })[key];
const wav = () => { const b = Buffer.alloc(44); b.write('RIFF'); return b; };

test('her name and common mis-transcriptions count as addressing her', () => {
    for (const text of ['Nodie, what time is it?', 'hey Nody', 'Noddy turn it up', 'nod.ie are you there', 'no dee help', 'what about you Nodey']) assert.ok(addressed(text), text);
    for (const text of ['nobody knows', 'the node is down', 'I nodded off', 'no deal']) assert.equal(addressed(text), false, text);
});

test('local gate: unaddressed speech is dropped only while media plays, with a follow-up window', () => {
    const now = 100000;
    assert.deepEqual(localTurnGate({ text: 'he never came back', mediaPlaying: true, now }), { accept: false, reason: 'media-unaddressed' });
    assert.deepEqual(localTurnGate({ text: 'Nodie, is it raining?', mediaPlaying: true, now }), { accept: true, reason: 'addressed' });
    assert.deepEqual(localTurnGate({ text: 'is it raining?', mediaPlaying: false, now }), { accept: true, reason: 'open' });
    const lastReply = { at: now - 9000, asked: false };
    assert.equal(localTurnGate({ text: 'and tomorrow', mediaPlaying: true, lastReply, now }).reason, 'follow-up');
    assert.equal(localTurnGate({ text: 'and tomorrow', mediaPlaying: true, lastReply: { at: now - 14000, asked: false }, now }).accept, false);
    assert.equal(localTurnGate({ text: 'yes please', mediaPlaying: true, lastReply: { at: now - 14000, asked: true }, now }).accept, true);
    assert.deepEqual(replyEnd('Shall I? Yes?', 0), { at: 1200, asked: true });
});

test('repeat check ignores case and punctuation and needs a substantial previous reply', () => {
    assert.ok(repeatsPrevious("I don't have access to private conversations.", "i DON'T have access, to private conversations"));
    assert.equal(repeatsPrevious('I do not have access to that.', "I don't have access to private conversations."), false);
    assert.equal(repeatsPrevious('Okay.', 'Okay.'), false);
});

test('turn metrics are validated and carry no text into the diagnostic log', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-turn-log-'));
    try {
        assert.equal(turnLogFields({ outcome: 'said', reason: 'addressed' }), null);
        assert.equal(turnLogFields({ outcome: 'gated', reason: 'because I said so' }), null);
        const fields = turnLogFields({ type: 'nodie.turn', outcome: 'replied', reason: 'follow-up', interrupted: true, tool: true, latency_ms: 812, words: 7, duration_ms: 2100, transcript: 'secret words' });
        assert.deepEqual(fields, { status: 'replied', code: 'follow-up', interrupted: true, tool: true, latencyMs: 812, count: 7, durationMs: 2100 });
        const logger = new Logger(dir);
        logger.write('info', 'voice.turn', { ...fields, transcript: 'secret words', interrupted: 'yes' });
        const line = fs.readFileSync(path.join(dir, 'nodie.jsonl'), 'utf8');
        assert.doesNotMatch(line, /secret/);
        const entry = JSON.parse(line);
        assert.equal(entry.event, 'voice.turn'); assert.equal(entry.latencyMs, 812); assert.equal(entry.tool, true);
        assert.equal(entry.interrupted, undefined, 'only real booleans are logged');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('local mode drops unaddressed speech while media plays: no model call, no history, gated log', async () => {
    const logs = [], appended = []; let chats = 0;
    const historyStore = { load: async () => ({ epoch: 'e', turns: [] }), append: async (...args) => { appended.push(args); return { epoch: 'e', turns: [] }; } };
    const voice = new LocalVoice({ config, historyStore, logger: { write: (level, event, fields) => logs.push([event, fields]) }, nowPlaying: async () => PLAYING, fetchImpl: async url => {
        if (url.includes('transcriptions')) return Response.json({ text: "I don't have access to private conversations" });
        if (url.includes('/api/chat')) { chats++; return Response.json({ message: { content: 'x' } }); }
        return new Response(wav());
    } });
    const result = await voice.converse(new Uint8Array(200));
    assert.equal(result.silent, true); assert.equal(result.transcript, ''); assert.equal(result.gated, 'media-unaddressed');
    assert.equal(chats, 0); assert.equal(appended.length, 0);
    assert.deepEqual(logs.find(([event]) => event === 'voice.turn')[1].code, 'media-unaddressed');
});

test('local mode replaces a word-for-word repeat of the previous reply', async () => {
    const previous = "I don't have access to private conversations.";
    const historyStore = { load: async () => ({ epoch: 'e', turns: [{ role: 'user', content: 'hm', at: 'x' }, { role: 'assistant', content: previous, at: 'x' }] }), append: async (epoch, user, reply) => ({ epoch: 'e', turns: [{ role: 'assistant', content: reply }] }) };
    let spoken;
    const voice = new LocalVoice({ config, historyStore, nowPlaying: async () => ({ state: 'unavailable' }), fetchImpl: async (url, options) => {
        if (url.includes('transcriptions')) return Response.json({ text: 'what did he say' });
        if (url.includes('/api/chat')) return Response.json({ message: { tool_calls: [{ function: { name: 'respond_to_user', arguments: { reply: previous } } }] } });
        if (url.includes('/api/tts')) spoken = JSON.parse(options.body).text;
        return new Response(wav());
    } });
    const result = await voice.converse(new Uint8Array(200));
    assert.equal(result.reply, REPEAT_FALLBACK); assert.equal(spoken, REPEAT_FALLBACK);
});

test('transcript saves user speech only once accepted, and never a gated turn', async () => {
    const saved = [];
    const transcript = new Transcript({ transcriptSession: async () => ({ epoch: 'e' }), saveTranscript: async (epoch, turn) => { saved.push({ ...turn }); return { saved: true, epoch }; } }, () => assert.fail('save failed'), { wordDeltas: true });
    await transcript.start();
    for (const delta of ['so', 'he', 'left']) transcript.event({ type: 'conversation.item.input_audio_transcription.delta', delta, start_time: 1 });
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(saved.length, 0, 'user speech is not checkpointed before the gate decides');
    transcript.event({ type: 'nodie.turn', outcome: 'gated', reason: 'media-unaddressed' });
    transcript.attribute([{ text: 'so', start: 1, end: 1.2 }]);
    await transcript.finish();
    assert.equal(saved.length, 0);
    for (const delta of ['Nodie', 'hello']) transcript.event({ type: 'conversation.item.input_audio_transcription.delta', delta, start_time: 2 });
    transcript.event({ type: 'response.created' });
    transcript.event({ type: 'response.text.delta', delta: 'Hi.' });
    await transcript.finish();
    assert.deepEqual(saved.map(t => [t.role, t.content]), [['user', 'Nodie hello'], ['assistant', 'Hi.']]);
});

test('spoken controls forget gated speech so it cannot prefix the next request', async () => {
    const actions = [];
    global.window = { nodie: { windowAction: async intent => actions.push(intent) } };
    try {
        const controls = new SpokenControls({ controls: {}, state: {} });
        await controls.event({ type: 'conversation.item.input_audio_transcription.delta', delta: 'the film said' });
        await controls.event({ type: 'nodie.turn', outcome: 'gated', reason: 'media-unaddressed' });
        await controls.event({ type: 'conversation.item.input_audio_transcription.delta', delta: 'Nodie, go full screen' });
        assert.equal(await controls.event({ type: 'response.created' }), true);
        assert.deepEqual(actions, ['fullscreen']);
    } finally { delete global.window; }
});

test('now-playing relay refreshes on any event once its report is 20 s old', async () => {
    const sent = []; let t = 0;
    global.window = { nodie: { nowPlaying: async () => ({ checkedAt: 'x', media: [] }) } };
    try {
        const relay = new NowPlayingRelay({ state: { wsHandler: { send: m => sent.push(m) } } }, { now: () => t });
        await relay.event({ type: 'response.audio.delta' });
        t = 10000; await relay.event({ type: 'response.audio.delta' });
        assert.equal(sent.length, 1);
        t = 21000; await relay.event({ type: 'response.audio.delta' });
        assert.equal(sent.length, 2);
        t = 22000; await relay.event({ type: 'input_audio_buffer.speech_started' });
        assert.equal(sent.length, 2, 'speech start is still throttled to 2 s');
        t = 23500; await relay.event({ type: 'input_audio_buffer.speech_started' });
        assert.equal(sent.length, 3);
    } finally { delete global.window; }
});

test('renderer forwards text-free turn metrics and sends push-to-talk to the backend', async () => {
    const logged = [], sent = [];
    const context = { window: { addEventListener() {}, nodie: { logTurn: async m => { logged.push(m); } } }, document: { readyState: 'loading', addEventListener() {} }, console: { debug() {}, log() {} }, module: { exports: {} }, setTimeout, clearTimeout };
    vm.runInNewContext(fs.readFileSync('renderer.js', 'utf8'), context);
    const renderer = context.module.exports;
    await renderer.handleRealtimeMessage({ type: 'nodie.turn', outcome: 'gated', reason: 'monologue', words: 80 });
    assert.equal(logged.length, 1); assert.equal(logged[0].reason, 'monologue');
    assert.equal(renderer.pushToTalk(), false, 'not connected');
    renderer.state.isConnected = true; renderer.state.wsHandler = { send: m => sent.push(m) };
    assert.equal(renderer.pushToTalk(), true);
    assert.equal(sent[0].type, 'session.update'); assert.equal(sent[0].session.nodie_push_to_talk, true);
});

test('silent sentinel variants are recognised; ordinary words are not', () => {
    const { isSilentReply } = require('../../lib/audio-gate');
    for (const reply of ['<silent>', ' [Silent]. ', '*silent*', 'Silent.', '<silence>', '<silent> sorry']) assert.ok(isSilentReply(reply), reply);
    for (const reply of ['Silent Night is a carol.', 'It was a silent film.', 'Was that for me?', '']) assert.equal(isSilentReply(reply), false, reply);
});

test('local mode: a <silent> reply speaks nothing and saves no history', async () => {
    const appended = [], logs = []; let ttsCalls = 0;
    const historyStore = { load: async () => ({ epoch: 'e', turns: [] }), append: async (...args) => { appended.push(args); return { epoch: 'e', turns: [] }; } };
    const voice = new LocalVoice({ config, historyStore, logger: { write: (level, event, fields) => logs.push([event, fields]) }, nowPlaying: async () => ({ state: 'unavailable' }), fetchImpl: async url => {
        if (url.includes('transcriptions')) return Response.json({ text: 'and then the detective opened the door' });
        if (url.includes('/api/chat')) return Response.json({ message: { tool_calls: [{ function: { name: 'respond_to_user', arguments: { reply: '<silent>' } } }] } });
        if (url.includes('/api/tts')) ttsCalls++;
        return new Response(wav());
    } });
    const result = await voice.converse(new Uint8Array(200));
    assert.equal(result.silent, true); assert.equal(result.reply, ''); assert.equal(result.transcript, '');
    assert.equal(ttsCalls, 0); assert.equal(appended.length, 0);
    assert.equal(logs.find(([event]) => event === 'voice.turn')[1].status, 'silent');
});

test('transcript keeps the user turn pending through response start and drops it if the reply is silent', async () => {
    const saved = [];
    const transcript = new Transcript({ transcriptSession: async () => ({ epoch: 'e' }), saveTranscript: async (epoch, turn) => { saved.push({ ...turn }); return { saved: true, epoch }; } }, () => assert.fail('save failed'), { wordDeltas: true });
    await transcript.start();
    transcript.event({ type: 'conversation.item.input_audio_transcription.delta', delta: 'narration', start_time: 1 });
    transcript.event({ type: 'response.created' });
    transcript.event({ type: 'nodie.turn', outcome: 'silent', reason: 'open' });
    transcript.event({ type: 'response.audio.done' });
    await transcript.queue;
    assert.equal(saved.length, 0);
    assert.equal(turnLogFields({ outcome: 'silent', reason: 'open', words: 1 }).status, 'silent');
});
