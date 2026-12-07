const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { addressed, localTurnGate, replyEnd, repeatsPrevious, stripSentinel, turnLogFields, ADDRESSED_FALLBACK, REPEAT_FALLBACK } = require('../../lib/audio-gate');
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

test('extra name variants: non-words anywhere; ordinary words only at the start or as a vocative', () => {
    for (const text of ['Notey, what time is it', 'hey noty', 'Naughty?', 'what is the time, nerdy?', 'Node E, lights off', 'No D, help', 'Knowdy what is that', 'nodia', 'okay notie, stop']) assert.ok(addressed(text), text);
    for (const text of ['you are so naughty', 'naughty dog', 'that is a nerdy joke', "no, don't", 'the node exporter', 'no doubt about it', 'he is not even here']) assert.equal(addressed(text), false, text);
});

test('local gate: unaddressed speech is dropped only while media plays, with a follow-up window', () => {
    const now = 100000;
    assert.deepEqual(localTurnGate({ text: 'he never came back', mediaPlaying: true, now }), { accept: false, reason: 'media-unaddressed' });
    assert.deepEqual(localTurnGate({ text: 'Nodie, is it raining?', mediaPlaying: true, now }), { accept: true, reason: 'addressed' });
    assert.deepEqual(localTurnGate({ text: 'is it raining?', mediaPlaying: false, now }), { accept: true, reason: 'open', aimed: true });
    const lastReply = { at: now - 9000, asked: false, opens: true };
    assert.equal(localTurnGate({ text: 'and tomorrow', mediaPlaying: true, lastReply, now }).reason, 'follow-up');
    assert.equal(localTurnGate({ text: 'and tomorrow', mediaPlaying: true, lastReply: { at: now - 14000, asked: false, opens: true }, now }).accept, false);
    assert.equal(localTurnGate({ text: 'yes please', mediaPlaying: true, lastReply: { at: now - 14000, asked: true, opens: true }, now }).accept, true);
    assert.equal(localTurnGate({ text: 'word '.repeat(40), mediaPlaying: true, lastReply, now }).accept, false, 'a long follow-up is TV');
    assert.deepEqual(replyEnd('Shall I? Yes?', 0), { at: 1200, asked: true, opens: true, clarifying: false, renews: true });
    // Only a reply to someone who addressed her (or push-to-talk, or an interruption) opens the window.
    assert.equal(replyEnd('Rain tomorrow.', 0, 'follow-up').opens, false);
    assert.equal(replyEnd('Paris.', 0, 'open').opens, false);
    assert.equal(localTurnGate({ text: 'and tomorrow', mediaPlaying: true, lastReply: { ...lastReply, opens: false }, now }).accept, false);
    // "Was that for me?" never opens a window and is not a question that lengthens it.
    assert.deepEqual(replyEnd('Was that for me?', 0, 'addressed'), { at: 1600, asked: false, opens: false, clarifying: true, renews: false });
    assert.deepEqual(localTurnGate({ text: 'what is this', mediaPlaying: true, now, pushToTalk: true }), { accept: true, reason: 'push-to-talk' });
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
        const fields = turnLogFields({ type: 'nodie.turn', outcome: 'replied', reason: 'follow-up', interrupted: true, tool: true, latency_ms: 812, words: 7, duration_ms: 2100, transcript: 'secret words', thought: 'retry', think_code: 'skill' });
        assert.deepEqual(fields, { status: 'replied', code: 'follow-up', interrupted: true, tool: true, latencyMs: 812, count: 7, durationMs: 2100, thought: 'retry', thinkCode: 'skill', bucket: 'lt1s' });
        // Unknown thinking values never reach the log.
        const odd = turnLogFields({ outcome: 'replied', reason: 'open', thought: 'I reasoned that...', think_code: '<think>' });
        assert.equal(odd.thought, undefined); assert.equal(odd.thinkCode, undefined);
        const logger = new Logger(dir);
        logger.write('info', 'voice.turn', { ...fields, transcript: 'secret words', interrupted: 'yes' });
        const line = fs.readFileSync(path.join(dir, 'nodie.jsonl'), 'utf8');
        assert.doesNotMatch(line, /secret/);
        const entry = JSON.parse(line);
        assert.equal(entry.event, 'voice.turn'); assert.equal(entry.latencyMs, 812); assert.equal(entry.tool, true); assert.equal(entry.thought, 'retry'); assert.equal(entry.bucket, 'lt1s');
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

test('now-playing relay refreshes on any event once its report is 5 s old', async () => {
    const sent = []; let t = 0;
    global.window = { nodie: { nowPlaying: async () => ({ checkedAt: 'x', media: [] }) } };
    try {
        const relay = new NowPlayingRelay({ state: { wsHandler: { send: m => sent.push(m) } } }, { now: () => t });
        await relay.event({ type: 'response.audio.delta' });
        t = 4000; await relay.event({ type: 'response.audio.delta' });
        assert.equal(sent.length, 1);
        t = 5500; await relay.event({ type: 'response.audio.delta' });
        assert.equal(sent.length, 2);
        t = 6500; await relay.event({ type: 'input_audio_buffer.speech_started' });
        assert.equal(sent.length, 2, 'speech start is still throttled to 2 s');
        t = 8000; await relay.event({ type: 'input_audio_buffer.speech_started' });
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
        if (url.includes('transcriptions')) return Response.json({ text: 'do you know who opened the door' });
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

function localVoice({ transcripts, replies, nowPlaying = async () => PLAYING, turns = [] }) {
    const chats = [], spoken = [], logs = [];
    let heard = 0;
    const historyStore = { load: async () => ({ epoch: 'e', turns }), append: async (epoch, user, reply) => ({ epoch: 'e', turns: [...turns, { role: 'user', content: user }, { role: 'assistant', content: reply }] }) };
    const voice = new LocalVoice({ config, historyStore, nowPlaying, logger: { write: (level, event, fields) => logs.push([event, fields]) }, fetchImpl: async (url, options) => {
        if (url.includes('transcriptions')) return Response.json({ text: transcripts[Math.min(heard++, transcripts.length - 1)] });
        if (url.includes('/api/chat')) { const body = JSON.parse(options.body); chats.push(body); return Response.json({ message: { content: typeof replies === 'function' ? replies(transcripts[heard - 1], body) : replies[Math.min(chats.length - 1, replies.length - 1)] } }); }
        if (url.includes('/api/tts')) spoken.push(JSON.parse(options.body).text);
        return new Response(wav());
    } });
    return { voice, chats, spoken, logs };
}

test('local mode: a turn that used her name is never silenced; it is regenerated with a nudge', async () => {
    const t = localVoice({ transcripts: ['Nodie, what is this programme?'], replies: (said, body) => /Do not reply <silent>/.test(body.messages[0].content) ? 'It is a nature documentary.' : '<silent>' });
    const result = await t.voice.converse(new Uint8Array(200));
    assert.equal(result.reply, 'It is a nature documentary.');
    assert.match(t.chats[0].messages[0].content, /something is playing on the TV/);
    assert.match(t.chats[0].messages[0].content, /The latest speech used your name/);
    assert.match(t.chats.at(-1).messages[0].content, /Do not reply <silent>/);
    const stubborn = localVoice({ transcripts: ['Nodie, hm'], replies: ['<silent>'] });
    assert.equal((await stubborn.voice.converse(new Uint8Array(200))).reply, ADDRESSED_FALLBACK);
});

test('local mode: push-to-talk bypasses the gate and may not be silenced', async () => {
    const t = localVoice({ transcripts: ['what is this'], replies: (said, body) => /Do not reply <silent>/.test(body.messages[0].content) ? 'A cooking show.' : '<silent>' });
    const result = await t.voice.converse(new Uint8Array(200), { pushToTalk: true });
    assert.equal(result.reply, 'A cooking show.');
    const gated = localVoice({ transcripts: ['what is this'], replies: ['x'] });
    assert.equal((await gated.voice.converse(new Uint8Array(200))).gated, 'media-unaddressed');
});

test('local mode: the model is told when nothing is playing', async () => {
    const t = localVoice({ transcripts: ['what is the capital of France'], replies: ['Paris.'], nowPlaying: async () => ({ state: 'unavailable' }) });
    await t.voice.converse(new Uint8Array(200));
    assert.match(t.chats[0].messages[0].content, /Right now nothing is playing on the TV\./);
    assert.doesNotMatch(t.chats[0].messages[0].content, /The latest speech (?:used your name|came from someone pressing)/);
});

test('local mode: "Was that for me?" is asked once until she is addressed again; then silence', async () => {
    const quiet = async () => ({ state: 'unavailable' });
    const t = localVoice({ transcripts: ['what about that one', 'what about this one', 'Nodie, hello', 'what about the other one'], replies: said => said.startsWith('Nodie') ? 'Hello!' : 'Was that for me?', nowPlaying: quiet });
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, 'Was that for me?');
    assert.equal(t.voice.lastReply.opens, false);
    const second = await t.voice.converse(new Uint8Array(200));
    assert.equal(second.silent, true); assert.equal(second.reply, '');
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, 'Hello!');
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, 'Was that for me?');
});

test('local mode: a request to repeat is not repeat-guarded; a mid-reply sentinel is never spoken', async () => {
    const previous = 'Tomorrow will be sunny with light winds.';
    const t = localVoice({ transcripts: ['say that again'], replies: [previous], nowPlaying: async () => ({ state: 'unavailable' }), turns: [{ role: 'user', content: 'Nodie weather' }, { role: 'assistant', content: previous }] });
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, previous);
    const mid = localVoice({ transcripts: ['Nodie, thanks'], replies: ['Okay. <silent>'] });
    const result = await mid.voice.converse(new Uint8Array(200));
    assert.equal(result.reply, 'Okay.'); assert.deepEqual(mid.spoken, ['Okay.']);
    assert.equal(stripSentinel('Fine. [silent] Bye.'), 'Fine. Bye.');
});

test('remote controls no longer bind Ctrl+Shift+T; push-to-talk stays a renderer/session option', () => {
    const source = fs.readFileSync('modules/remote-controls.js', 'utf8');
    assert.doesNotMatch(source, /pushToTalk/);
    assert.match(fs.readFileSync('renderer.js', 'utf8'), /nodie_push_to_talk: true/);
});

test('a Sofa ask (push-to-talk text turn) while media plays is answered even if the model first replies <silent>', async () => {
    const t = localVoice({ transcripts: ['unused'], replies: (said, body) => /Do not reply <silent>/.test(body.messages[0].content) ? 'That is Bluey.' : '<silent>' });
    // As lib/voice-service.js calls it for Sofa's mic button.
    const answer = await t.voice.converse(null, { text: 'what is this', persist: false, speak: false, pushToTalk: true, history: [] });
    assert.equal(answer.reply, 'That is Bluey.');
    assert.notEqual(answer.silent, true);
    assert.match(t.chats[0].messages[0].content, /something is playing on the TV/);
    assert.ok(!t.logs.some(([event, fields]) => event === 'voice.turn' && ['gated', 'silent'].includes(fields.status)));
});

// Un-named requests seen in real use and in the toolbench (same list as tests/test_audio_gate.py AIMED).
const AIMED = ['what time is it', 'is it going to rain?', 'can you help me', 'turn the lights off', 'please play some music',
    "what's on tonight", 'tell me a joke', 'thank you', 'I need the weather', 'Lights on', 'Lights off', 'Volume up',
    'Good morning', 'Good night', 'Timer for ten minutes', "Let's play a game", 'Sing a song', 'Which one is bigger',
    'Whose turn is it', 'Pardon', 'Again', 'Repeat that', 'Cancel that', 'Never mind', 'My name is Ben',
    'I want to watch something funny tonight with the family', 'Can we put the heating up a bit this evening',
    'could I have the forecast for the weekend at home please'];
test('local gate: with nothing playing, only longer un-named statements that are not aimed at her are dropped', () => {
    const now = 100000;
    for (const text of ["he said he'd be back by six tonight", 'so anyway we went to the shop and it was shut', 'the dog needs a walk later after dinner', 'you '.repeat(25)]) assert.deepEqual(localTurnGate({ text, mediaPlaying: false, now }), { accept: false, reason: 'unaddressed-idle' }, text);
    for (const text of [...AIMED, 'Dinner is ready', 'Oh dear', 'Weather tomorrow', 'Yes', 'No']) assert.equal(localTurnGate({ text, mediaPlaying: false, now }).reason, 'open', text);
    // Quiet-room window: 15 s after a reply to speech that was for her; a reply to a not-aimed turn does not renew it.
    const statement = 'right that sounds lovely for the weekend with the kids';
    assert.equal(localTurnGate({ text: statement, mediaPlaying: false, now, lastReply: replyEnd('Shall I check?', now - 12000, 'addressed') }).reason, 'open');
    assert.equal(localTurnGate({ text: statement, mediaPlaying: false, now, lastReply: replyEnd('Sunny.', now - 1000, 'open', false) }).reason, 'unaddressed-idle');
    // After "Was that for me?": a yes says it was for her (confirmed: answered, but not her name); other longer statements are not heard.
    const asked = replyEnd('Was that for me?', now - 5000, 'open');
    assert.equal(localTurnGate({ text: 'yes it was the one I meant the other day', mediaPlaying: false, now, lastReply: asked }).reason, 'confirmed');
    assert.equal(localTurnGate({ text: 'anyway we went to the shop and it was shut', mediaPlaying: false, now, lastReply: asked }).reason, 'unaddressed-idle');
});

test('local gate: a media follow-up must be short (12 words) or a question', () => {
    const now = 100000, lastReply = { at: now - 1000, asked: false, opens: true, clarifying: false };
    assert.equal(localTurnGate({ text: 'and then we went down to the river and sat there for an hour or two', mediaPlaying: true, now, lastReply }).accept, false);
    assert.equal(localTurnGate({ text: 'and what about the weekend if we go to the coast with the kids?', mediaPlaying: true, now, lastReply }).reason, 'follow-up');
});

test('sentinel spellings, clarification variants and "Node E" match audio_gate.py', () => {
    const { isSilentReply, isClarification } = require('../../lib/audio-gate');
    for (const reply of ['Assistant: <silent>', '_silent_', '(stays silent)', '<silenced>', '<no response>', '&lt;silent&gt;', '< silent >', '<think>tv</think> <silent>', '</silent>',
        '<silent', '<|silent|>', '<s>silent</s>', '"<silent>"', '...<silent>', '- <silent> -', '#silent#', 'Silence!']) assert.ok(isSilentReply(reply), reply);
    for (const reply of ['Assistants are useful.', '(about 9 degrees)', 'Tom & Jerry']) assert.equal(isSilentReply(reply), false, reply);
    assert.equal(stripSentinel('Okay. < silent >'), 'Okay.'); assert.equal(stripSentinel('Fine. (stays silent) Bye.'), 'Fine. Bye.');
    for (const text of ['Was that for me?', 'Was that meant for me?', 'Were you talking to me?', 'Did you mean me?']) assert.ok(isClarification(text), text);
    for (const text of ['That one is for me to decide, but here is a long answer about it all.', 'Play that one for me too please', 'Okay, I will do that for me.']) assert.equal(isClarification(text), false, text);
    assert.ok(addressed('Node E what is this')); assert.equal(addressed('the node exporter is down'), false);
});

test('local mode: un-named idle talk never reaches the model and is logged as unaddressed-idle', async () => {
    const t = localVoice({ transcripts: ['so then he told her everything about the trip'], replies: ['x'], nowPlaying: async () => ({ state: 'unavailable' }) });
    const result = await t.voice.converse(new Uint8Array(200));
    assert.equal(result.gated, 'unaddressed-idle'); assert.equal(t.chats.length, 0);
    assert.equal(t.logs.find(([event]) => event === 'voice.turn')[1].code, 'unaddressed-idle');
});
