const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Attention, attentionState, FOLLOW_UP_MS } = require('../../lib/attention');
const { addressed, isRefusal, localTurnGate, mayClarify, CLARIFY_COOLDOWN_MS, REPEAT_FALLBACK, ADDRESSED_FALLBACK } = require('../../lib/audio-gate');
const { parseCommand } = require('../../lib/sofa-screen');
const { parsePhotoCommand } = require('../../lib/immich');
const { stripWake } = require('../../lib/voice-service');
const { LocalVoice, wavDurationMs } = require('../../lib/local-voice');
const { SpokenControls } = require('../../modules/spoken-controls');
const { normalize, validateSettingsPatch } = require('../../lib/config-schema');

const values = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'test-model' };
const config = (key, fallback) => values[key] || fallback;
const wav = () => { const b = Buffer.alloc(44); b.write('RIFF'); return new Response(b); };
const QUIET = async () => ({ state: 'unavailable' });
const PLAYING = async () => ({ state: 'reported', media: [{ state: 'playing', title: 'Synthetic' }] });
const fixed = state => new Attention({ state: () => state });

// ---- What "on screen" means --------------------------------------------------------------------
test('attention: on screen is here, visible and full screen; the corner, away, hidden and Off need her name', () => {
    assert.equal(attentionState({ here: true, visible: true, fullscreen: true, mode: 'tv' }), 'on-screen');
    assert.equal(attentionState({ here: true, visible: true, fullscreen: true, mode: 'compact' }), 'on-screen');
    // Sofa's screen-in-screen corner / picture-in-picture: --tv (or --fullscreen) and not full screen.
    assert.equal(attentionState({ here: true, visible: true, fullscreen: false, mode: 'tv' }), 'off');
    assert.equal(attentionState({ here: true, visible: true, fullscreen: false, mode: 'fullscreen' }), 'off');
    // The desktop avatar: only the follow-up window.
    assert.equal(attentionState({ here: true, visible: true, fullscreen: false, mode: 'compact' }), 'window');
    // Away (launcher away, another app full screen) or hidden/minimised.
    assert.equal(attentionState({ here: false, visible: true, fullscreen: true, mode: 'tv' }), 'off');
    assert.equal(attentionState({ here: true, visible: false, fullscreen: true, mode: 'tv' }), 'off');
    // Setting Off.
    assert.equal(attentionState({ enabled: false, here: true, visible: true, fullscreen: true, mode: 'tv' }), 'off');
    assert.equal(attentionState({ enabled: 'false', here: true, visible: true, fullscreen: true, mode: 'tv' }), 'off');
});

test('attention: on screen addresses every turn unless something is playing; Off and away never do', () => {
    assert.equal(fixed('on-screen').addressed(), 'on-screen');
    assert.equal(fixed('on-screen').addressed({ mediaPlaying: true }), null);
    assert.equal(fixed('off').addressed(), null);
    assert.equal(new Attention({ state: () => 'nonsense' }).addressed(), null);
    assert.equal(new Attention({ state: () => { throw new Error('gone'); } }).addressed(), null);
});

test('attention: the follow-up window lasts 20 s after her reply and then expires', () => {
    let now = 1000, state = 'window';
    const attention = new Attention({ state: () => state, now: () => now });
    assert.equal(attention.addressed(), null, 'no reply yet: her name is needed');
    attention.replied();
    now += FOLLOW_UP_MS - 1;
    assert.equal(attention.addressed(), 'follow-up');
    now += 2;
    assert.equal(attention.addressed(), null, 'expired');
    // A reply given while she was off screen opens no window.
    state = 'off'; attention.replied(); state = 'window';
    assert.equal(attention.addressed(), null);
    // Moved into Sofa's corner straight after replying: her name is needed again.
    attention.replied(); state = 'off';
    assert.equal(attention.addressed(), null);
});

test('settings: "Listen without her name while she\'s on screen" defaults on; Off is saved as false', () => {
    assert.equal(normalize({}).LISTEN_ON_SCREEN, true);
    assert.equal(normalize({ listenOnScreen: false }).LISTEN_ON_SCREEN, false);
    assert.doesNotThrow(() => validateSettingsPatch({ LISTEN_ON_SCREEN: false }));
    assert.throws(() => validateSettingsPatch({ LISTEN_ON_SCREEN: 'no' }));
    const html = fs.readFileSync('settings.html', 'utf8');
    const privacy = html.slice(html.indexOf('id="sec-privacy"'));
    assert.match(privacy.slice(0, privacy.indexOf('class="section"', 10)), /id="listenOnScreen" type="checkbox"/);
});

// ---- Fast commands keep their guards -------------------------------------------------------------
test('on screen: screen and photo commands need no name, but negated, quoted and conditional ones still never fire', () => {
    assert.equal(parseCommand('open Netflix'), null, 'off screen: her name is needed');
    assert.deepEqual(parseCommand('open Netflix', { addressed: true }), { action: 'open', target: 'netflix' });
    for (const text of ["don't open Netflix", 'never open Netflix', 'if you open Netflix I will be cross', 'he said "open Netflix"', 'what does open Netflix mean', 'open Netflix later'])
        assert.equal(parseCommand(text, { addressed: true }), null, text);
    assert.equal(parsePhotoCommand('show photos from last Christmas'), null);
    assert.ok(parsePhotoCommand('show photos from last Christmas', { addressed: true }));
});

// ---- Local voice -------------------------------------------------------------------------------
// A model turn may make two chat calls (tools, then a plain answer): replies key off the nudge and the words heard.
const nudged = body => /do not ask whether it was for you/.test(body.messages[0].content);
const heard = body => body.messages.at(-1).content;
function local({ transcript, attention, reply = 'Okay.', call, sofaScreen, sofaIntent, nowPlaying = QUIET, ...options }) {
    const chats = [], logs = [];
    const voice = new LocalVoice({ ...options, config, sofaScreen, sofaIntent, nowPlaying, logger: { write: (level, event, fields) => logs.push([event, fields]) }, fetchImpl: async (url, request) => {
        if (url.includes('transcriptions')) return Response.json({ text: typeof transcript === 'function' ? transcript() : transcript });
        if (url.includes('/api/chat')) {
            const body = JSON.parse(request.body); chats.push(body);
            if (call && chats.length === 1) return Response.json({ message: { tool_calls: [{ function: call }] } });
            return Response.json({ message: { content: typeof reply === 'function' ? reply(body, chats.length) : reply } });
        }
        return wav();
    } });
    if (attention) voice.attention = attention;
    return { voice, chats, logs };
}
const fakeScreen = () => { const executed = []; return { executed, available: async () => true, execute: async (args, options) => { executed.push({ args, options }); return { status: 'done', say: 'Opening Netflix.' }; } }; };

test('local mode: on screen, an un-named screen command runs after the intent check (told she is on screen)', async () => {
    const screen = fakeScreen(); let intentOptions;
    const t = local({ transcript: 'open Netflix', attention: fixed('on-screen'), call: { name: 'sofa_screen', arguments: { action: 'open', target: 'Netflix' } }, sofaScreen: screen, sofaIntent: async (_t, _p, _prev, options) => { intentOptions = options; return true; } });
    const result = await t.voice.converse(new Uint8Array(200));
    assert.equal(result.reply, 'Opening Netflix.');
    assert.deepEqual(intentOptions, { onScreen: true });
    assert.deepEqual(screen.executed[0].options, { utterance: 'open Netflix', addressed: true });
    assert.match(t.chats[0].messages[0].content, /You are on screen and in a conversation with them/);
    assert.equal(t.logs.find(([event]) => event === 'voice.turn')?.[1]?.code ?? 'on-screen', 'on-screen');
});

test('local mode: being on screen never bypasses the intent model (a refusal changes nothing)', async () => {
    const screen = fakeScreen();
    const t = local({ transcript: "don't open Netflix", attention: fixed('on-screen'), call: { name: 'sofa_screen', arguments: { action: 'open', target: 'Netflix' } }, sofaScreen: screen, sofaIntent: async () => false, reply: 'Okay, I will leave it.' });
    const result = await t.voice.converse(new Uint8Array(200));
    assert.equal(screen.executed.length, 0);
    assert.equal(result.reply, 'Okay, I will leave it.');
});

test('local mode: away or in the corner, an un-named screen command needs her name (as before)', async () => {
    for (const attention of [fixed('off'), undefined]) {
        let intentArgs;
        const t = local({ transcript: 'open Netflix', attention, call: { name: 'sofa_screen', arguments: { action: 'open', target: 'Netflix' } }, sofaScreen: fakeScreen(), sofaIntent: async (...args) => { intentArgs = args; return false; }, reply: 'Which one?' });
        await t.voice.converse(new Uint8Array(200));
        assert.equal(intentArgs.length, 3, 'the name-required intent check, with no on-screen option');
        assert.doesNotMatch(t.chats[0].messages[0].content, /You are on screen/);
    }
});

test('local mode: on screen with something playing is not addressed (TV dialogue)', async () => {
    const t = local({ transcript: 'he never came back', attention: fixed('on-screen'), nowPlaying: PLAYING });
    assert.equal((await t.voice.converse(new Uint8Array(200))).gated, 'media-unaddressed');
});

test('local mode: write tools get onScreen, not addressed; the recognised check is unchanged', async () => {
    let ctx;
    const homeAssistant = { tools: () => [{ type: 'function', function: { name: 'homeassistant.control', description: 'x', parameters: { type: 'object', properties: {} } } }], handles: name => name === 'homeassistant.control', call: async (_name, _args, context) => { ctx = context; return { status: 'refused' }; } };
    const t = local({ transcript: 'turn the lights on in the lounge', attention: fixed('on-screen'), homeAssistant, call: { name: 'homeassistant.control', arguments: {} }, reply: 'I could not do that.' });
    await t.voice.converse(new Uint8Array(200));
    assert.equal(ctx.addressed, false, '"named" payments and similar still need her name');
    assert.equal(ctx.onScreen, true);
    assert.equal(ctx.recognised, false);
    const named = local({ transcript: 'Nogi, turn the lights on in the lounge', attention: fixed('off'), homeAssistant, call: { name: 'homeassistant.control', arguments: {} }, reply: 'Done.' });
    await named.voice.converse(new Uint8Array(200));
    assert.equal(ctx.addressed, true, '"Nogi" is her name');
    assert.equal(ctx.onScreen, false);
});

test('local mode: setting Off (attention off) restores name-required: idle un-named talk is dropped', async () => {
    const t = local({ transcript: 'so then he told her everything about the trip', attention: new Attention({ state: () => attentionState({ enabled: false, here: true, visible: true, fullscreen: true, mode: 'tv' }) }) });
    assert.equal((await t.voice.converse(new Uint8Array(200))).gated, 'unaddressed-idle');
    const on = local({ transcript: 'so then he told her everything about the trip', attention: fixed('on-screen') });
    assert.equal((await on.voice.converse(new Uint8Array(200))).reply, 'Okay.');
});

// ---- "Was that for me?" --------------------------------------------------------------------------
test('on screen: she never asks "Was that for me?" (or says it was not for her); the reply is regenerated', async () => {
    for (const first of ['Was that for me?', 'That was not for me.', '<silent>']) {
        const t = local({ transcript: 'what about that one', attention: fixed('on-screen'), reply: body => nudged(body) ? 'That one is the blue one.' : first });
        const result = await t.voice.converse(new Uint8Array(200));
        assert.equal(result.reply, 'That one is the blue one.', first);
        assert.ok(t.chats.some(nudged));
    }
    const stubborn = local({ transcript: 'what about that one', attention: fixed('on-screen'), reply: 'Was that for me?' });
    assert.equal((await stubborn.voice.converse(new Uint8Array(200))).reply, ADDRESSED_FALLBACK);
});

test('follow-up window: the next turn after her reply is addressed, so no "Was that for me?"', async () => {
    let now = Date.now();
    const attention = new Attention({ state: () => 'window', now: () => now });
    const said = ['Nodie, what is the capital of France', 'and Spain'];
    let turn = 0;
    const t = local({ transcript: () => said[turn++], attention, reply: body => /France/.test(heard(body)) ? 'Paris.' : nudged(body) ? 'Madrid.' : 'Was that for me?' });
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, 'Paris.');
    assert.equal(attention.repliedAt, null, 'not before her window has played the reply');
    now += 30000;
    attention.replied(); // her window finished playing "Paris." (local-voice-session onended -> attention-replied)
    now += 5000;
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, 'Madrid.');
});

test('off screen: "Was that for me?" only for an aimed question or request, at most once in a few minutes', async () => {
    assert.equal(mayClarify('what about that one'), true);
    assert.equal(mayClarify('open the other one'), true);
    assert.equal(mayClarify('hmm'), false, 'not clearly aimed: silence instead');
    assert.equal(mayClarify('what about that one', { lastAt: 0, now: CLARIFY_COOLDOWN_MS - 1 }), false);
    assert.equal(mayClarify('what about that one', { lastAt: 0, now: CLARIFY_COOLDOWN_MS }), true);
    assert.equal(mayClarify('what about that one', { addressedTurn: true }), false);
    const said = ['what about that one', 'what about this one'];
    let turn = 0;
    const t = local({ transcript: () => said[turn++], attention: fixed('off'), reply: 'Was that for me?' });
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, 'Was that for me?');
    assert.equal((await t.voice.converse(new Uint8Array(200))).silent, true, 'not twice within the cooldown');
    // Long after: allowed again.
    t.voice.clarifiedAt -= CLARIFY_COOLDOWN_MS;
    turn = 0;
    // (The same words as her previous reply become the repeat guard's "Sorry, was that for me?".)
    assert.match((await t.voice.converse(new Uint8Array(200))).reply, /was that for me\?/i);
    // Not aimed: silence, never the question.
    const vague = local({ transcript: 'mm right', attention: fixed('off'), reply: 'Was that for me?' });
    assert.equal((await vague.voice.converse(new Uint8Array(200))).silent, true);
    assert.equal(REPEAT_FALLBACK, 'Sorry, was that for me?');
});

// ---- Real TV transcripts -------------------------------------------------------------------------
test('real transcripts: "Navy", "Nogi", "Nody" are her name at the start before a command or question', () => {
    for (const text of ['Hey Navy, remember that the bins go out on Tuesday', 'Nogi, turn the lights on in the lounge', 'Hey Nogi, how many films do we have?', 'Nody, what time is it', 'Nadie, open YouTube', 'Nadia, can you pause it', 'Naughty, what is on?'])
        assert.ok(addressed(text), text);
    for (const text of ['the navy sailed at dawn', 'Navy is my favourite colour', 'Navy blue looks nice', 'Naughty boy', 'my friend Nadia is coming round', 'you are so naughty'])
        assert.equal(addressed(text), false, text);
    // The same list is stripped from a woken request.
    assert.equal(stripWake('Hey Navy, what is the weather'), 'what is the weather');
    // Sofa Launcher, as heard.
    for (const text of ['Nodie, go to safe launch', 'Nodie, open the safer launcher', 'Nodie, back to safe launcher']) assert.deepEqual(parseCommand(text), { action: 'home' }, text);
});

test('real transcripts: "That was not for me" is never spoken; "It is for you" then counts as addressed', async () => {
    assert.ok(isRefusal('That was not for me.')); assert.ok(isRefusal("That wasn't for me")); assert.equal(isRefusal('That is not for me to decide, but the forecast says rain all week long.'), false);
    const said = ['the lights in the lounge', 'It is for you. Can you turn the lights on in the lounge?'];
    let turn = 0;
    const t = local({ transcript: () => said[turn++], attention: fixed('off'), reply: body => /It is for you/.test(heard(body)) ? 'Which lights in the lounge?' : 'That was not for me.' });
    const first = await t.voice.converse(new Uint8Array(200));
    assert.equal(first.silent, true, 'the refusal is silence');
    const second = await t.voice.converse(new Uint8Array(200));
    assert.equal(second.reply, 'Which lights in the lounge?');
    assert.match(t.chats.at(-1).messages[0].content, /They have just told you the speech is for you/);
    // Not while something plays, and not "no" / "it was not".
    const now = 100000;
    assert.equal(localTurnGate({ text: 'yes it was', mediaPlaying: false, now, silencedAt: now - 2000 }).reason, 'confirmed');
    assert.equal(localTurnGate({ text: 'yes it was', mediaPlaying: true, now, silencedAt: now - 2000 }).accept, false);
    assert.notEqual(localTurnGate({ text: 'no it was not', mediaPlaying: false, now, silencedAt: now - 2000 }).reason, 'confirmed');
    assert.notEqual(localTurnGate({ text: 'yes it was', mediaPlaying: false, now, silencedAt: now - 60000 }).reason, 'confirmed');
});

// ---- Unmute wiring -------------------------------------------------------------------------------
test('Unmute mode: main passes attention to screen and photo commands; her page tells the audio gate', () => {
    const main = fs.readFileSync('main.js', 'utf8'), renderer = fs.readFileSync('renderer.js', 'utf8');
    assert.match(main, /sofaScreen\.voiceCommand\(text, \{ addressed: await attentionAddressed\(heard\)/);
    assert.match(main, /photoCommand\(text, \{ addressed: await attentionAddressed\(heard\) \}\)/);
    assert.match(main, /attention\.addressed\(\{ mediaPlaying: await mediaPlayingNow\(\), at: Date\.now\(\) - since \}\)/);
    assert.match(renderer, /nodie_attention: \['on-screen', 'window'\]\.includes\(this\.attentionState\)/);
    assert.match(renderer, /if \(this\.replyAudible\) this\.repliedWhenDrained\(\)/);
    const adapter = fs.readFileSync('unmute-service/prepare-audio-gate.py', 'utf8');
    assert.match(adapter, /nodie_attention: Literal\["on-screen", "window", "off"\] \| None = None/);
    assert.match(adapter, /allow_clarify=gate\.may_clarify\(\)/);
});

// ---- Review follow-ups ---------------------------------------------------------------------------
test('a confirmation ("Yes. What is my wallet balance?") is answered but is not her name: skills never see addressed', async () => {
    let ctx;
    const payments = { tools: () => [{ type: 'function', function: { name: 'payments.balance', description: 'x', parameters: { type: 'object', properties: {} } } }], handles: name => name === 'payments.balance', call: async (_name, _args, context) => { ctx = context; return { status: 'withheld' }; } };
    const said = ['what about the money one', 'Yes. What is my wallet balance?'];
    let turn = 0;
    const t = local({ transcript: () => said[turn++], attention: fixed('off'), payments, reply: body => /wallet/.test(heard(body)) ? 'I can tell you when you ask me by name.' : 'Was that for me?' });
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, 'Was that for me?');
    const first = t.chats.length;
    // The model calls the payments tool on the confirmation turn.
    const calls = [];
    t.voice.fetch = async (url, request) => {
        if (url.includes('transcriptions')) return Response.json({ text: said[1] });
        if (url.includes('/api/chat')) { const body = JSON.parse(request.body); calls.push(body); return Response.json(calls.length === 1 ? { message: { tool_calls: [{ function: { name: 'payments.balance', arguments: {} } }] } } : { message: { content: 'I can tell you when you ask me by name.' } }); }
        return wav();
    };
    const result = await t.voice.converse(new Uint8Array(200));
    assert.ok(first > 0);
    assert.equal(result.reply, 'I can tell you when you ask me by name.');
    assert.equal(ctx.addressed, false, 'payments "named" mode keeps withholding amounts');
    assert.equal(ctx.confirmed, true);
    assert.equal(ctx.onScreen, false);
    assert.equal(localTurnGate({ text: 'Yes. What is my wallet balance?', mediaPlaying: false, now: 10000, silencedAt: 9000 }).reason, 'confirmed');
});

const wavOf = ms => { const rate = 16000, data = Math.round(rate * 2 * ms / 1000), b = Buffer.alloc(44 + data); b.write('RIFF'); b.writeUInt32LE(36 + data, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(data, 40); return new Uint8Array(b); };

test('follow-up window is judged at speech onset: started at 15 s, spoke for 6 s, still addressed', async () => {
    assert.equal(wavDurationMs(wavOf(6000)), 6000);
    assert.equal(wavDurationMs(new Uint8Array(200)), 0);
    const statement = 'so then he told her everything about the trip we took last summer';
    const attention = new Attention({ state: () => 'window' });
    attention.replied(Date.now() - 21000);
    const t = local({ transcript: statement, attention });
    assert.equal((await t.voice.converse(wavOf(6000))).reply, 'Okay.', 'onset 15 s after her reply');
    const late = new Attention({ state: () => 'window' });
    late.replied(Date.now() - 25000);
    const l = local({ transcript: statement, attention: late });
    assert.equal((await l.voice.converse(wavOf(2000))).gated, 'unaddressed-idle', 'onset 23 s after: expired');
    // An explicit start time wins.
    const given = new Attention({ state: () => 'window' });
    given.replied(Date.now() - 40000);
    const g = local({ transcript: statement, attention: given });
    assert.equal((await g.voice.converse(wavOf(1000), { startedAt: Date.now() - 25000 })).reply, 'Okay.');
});

test('Unmute: her page sends how long ago the turn began, so main judges the window at speech onset', async () => {
    const sent = [];
    global.window = { nodie: { sofaVoiceCommand: async (text, heard) => { sent.push({ text, heard }); return { handled: false }; }, photoVoiceCommand: async () => ({ handled: false }) } };
    try {
        const controls = new SpokenControls({ state: {} });
        const realNow = Date.now;
        let now = 1000;
        Date.now = () => now;
        try {
            await controls.event({ type: 'conversation.item.input_audio_transcription.delta', delta: 'open' });
            now += 6000;
            await controls.event({ type: 'conversation.item.input_audio_transcription.delta', delta: 'Netflix' });
            now += 500;
            await controls.event({ type: 'response.created' });
        } finally { Date.now = realNow; }
        assert.deepEqual(sent, [{ text: 'open Netflix', heard: { sinceMs: 6500 } }]);
    } finally { delete global.window; }
});

test('Unmute: a suppressed (<silent>) reply opens no follow-up window; a spoken one does', async () => {
    const vm = require('node:vm');
    let replied = 0;
    const context = { window: { addEventListener() {}, nodie: { logTurn: async () => {}, attentionReplied: () => { replied++; } } }, document: { readyState: 'loading', addEventListener() {} }, console: { debug() {}, log() {}, error() {}, warn() {} }, module: { exports: {} }, setTimeout, clearTimeout, atob, Uint8Array };
    vm.runInNewContext(fs.readFileSync('renderer.js', 'utf8'), context);
    const renderer = context.module.exports;
    let busy = false;
    renderer.state.audioPlayback = { announcementBusy: () => busy, beginResponse() {}, setMuted() {}, initialize: async () => {}, processAudioDelta: async () => {}, stop: async () => {} };
    const send = async data => { try { await renderer.handleRealtimeMessage(data); } catch { /* playback is not available here */ } };
    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    // The gate suppresses the reply: a silent turn, then audio.done with no speech.
    await send({ type: 'response.created' });
    await send({ type: 'nodie.turn', outcome: 'silent', reason: 'open' });
    await send({ type: 'response.audio.done' });
    assert.equal(replied, 0);
    // No audio at all before audio.done is silent too.
    await send({ type: 'response.created' });
    await send({ type: 'response.audio.done' });
    assert.equal(replied, 0);
    // A spoken reply: main is told when playback drains, not when the last audio arrives.
    await send({ type: 'response.created' });
    await send({ type: 'response.audio.delta', delta: 'AAAA' });
    busy = true;
    await send({ type: 'response.audio.done' });
    await wait(250);
    assert.equal(replied, 0, 'still playing buffered audio');
    busy = false;
    await wait(250);
    assert.equal(replied, 1);
    // A new response before the old one drained supersedes it.
    await send({ type: 'response.created' });
    await send({ type: 'response.audio.delta', delta: 'AAAA' });
    busy = true;
    await send({ type: 'response.audio.done' });
    await send({ type: 'response.created' });
    busy = false;
    await wait(250);
    assert.equal(replied, 1);
});

test('refusal: only a whole "That wasn\'t for me" is a refusal, never "That wasn\'t for me to decide, but ..."', async () => {
    assert.equal(isRefusal("That wasn't for me to decide, but it looks like rain."), false);
    assert.equal(isRefusal("That wasn't for me to decide"), false);
    assert.ok(isRefusal("That wasn't for me."));
    assert.ok(isRefusal('Sorry, that was not meant for me'));
    const t = local({ transcript: 'what about tomorrow', attention: fixed('off'), reply: "That wasn't for me to decide, but it looks like rain." });
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, "That wasn't for me to decide, but it looks like rain.");
});

test('"Turn the lights on in the lounge" kept silent, then "It is for you": the model gets the request; checks still apply', async () => {
    let ctx;
    const homeAssistant = { tools: () => [{ type: 'function', function: { name: 'homeassistant.control', description: 'x', parameters: { type: 'object', properties: {} } } }], handles: name => name === 'homeassistant.control', call: async (_name, _args, context) => { ctx = context; return { status: 'refused' }; } };
    const said = ['turn the lights on in the lounge', 'It is for you'];
    let turn = 0;
    const t = local({ transcript: () => said[turn++], attention: fixed('off'), homeAssistant, reply: '<silent>' });
    assert.equal((await t.voice.converse(new Uint8Array(200))).silent, true);
    assert.equal(t.voice.history.length, 0, 'the silenced request is not saved');
    const calls = [];
    t.voice.fetch = async (url, request) => {
        if (url.includes('transcriptions')) return Response.json({ text: said[1] });
        if (url.includes('/api/chat')) { const body = JSON.parse(request.body); calls.push(body); return Response.json(calls.length === 1 ? { message: { tool_calls: [{ function: { name: 'homeassistant.control', arguments: {} } }] } } : { message: { content: 'I need you to ask me by name for that.' } }); }
        return wav();
    };
    await t.voice.converse(new Uint8Array(200));
    // Home Assistant's manifest offers its tools on every turn; its deep (thinking) routing reads the restored request.
    assert.ok(calls[0].tools.some(tool => tool.function.name === 'homeassistant.control'));
    const ha = t.voice.skills.find(entry => entry.id === 'home-assistant');
    assert.equal(ha.topic, undefined);
    assert.equal(ha.deep('It is for you'), false);
    assert.equal(ha.deep('turn the lights on in the lounge It is for you'), true);
    const users = calls[0].messages.filter(m => m.role === 'user').map(m => m.content);
    assert.deepEqual(users.slice(-2), ['turn the lights on in the lounge', 'It is for you']);
    assert.equal(ctx.turn.previousUser, 'turn the lights on in the lounge');
    assert.equal(ctx.turn.utterance, 'It is for you');
    assert.equal(ctx.addressed, false, 'not her name: Home Assistant\'s own intent check still decides');
    assert.equal(ctx.recognised, false);
    assert.ok(!t.voice.history.some(m => m.content === 'turn the lights on in the lounge'), 'never saved to history');
    assert.equal(t.voice.silencedRequest, null, 'dropped after use');
});

test('a silenced request is dropped once the confirmation window ends', async () => {
    const said = ['turn the lights on in the lounge', 'It is for you'];
    let turn = 0;
    const t = local({ transcript: () => said[turn++], attention: fixed('off'), reply: body => heard(body) === 'It is for you' ? (body.messages.some(m => m.role === 'user' && /lights/.test(m.content)) ? 'Lights.' : 'What can I do?') : '<silent>' });
    assert.equal((await t.voice.converse(new Uint8Array(200))).silent, true);
    t.voice.silencedRequest.at -= 60000; t.voice.silencedAt -= 60000;
    const result = await t.voice.converse(new Uint8Array(200));
    assert.equal(result.reply, 'What can I do?');
});

test('a negated confirmation ("No, it wasn\'t for you") is not one', () => {
    const { confirmsForYou } = require('../../lib/audio-gate');
    const now = 100000;
    for (const text of ["No, it wasn't for you", "It's not for you", 'it is not for you', 'No', 'Never mind', "nah that wasn't for you", "It isn't for you"]) {
        assert.equal(confirmsForYou(text), false, text);
        assert.notEqual(localTurnGate({ text, mediaPlaying: false, now, silencedAt: now - 2000 }).reason, 'confirmed', text);
    }
    for (const text of ['It is for you', 'Yes', "Yes, it's for you"]) assert.equal(confirmsForYou(text), true, text);
});

test('a confirmed request is routed by its own words: the real Jellyfin topic offers its tools on "It is for you"', async () => {
    const jellyfin = { tools: () => [{ type: 'function', function: { name: 'jellyfin.search', description: 'x', parameters: { type: 'object', properties: {} } } }], handles: name => name === 'jellyfin.search', call: async () => ({ status: 'ok' }) };
    const said = ['how many films do we have', 'It is for you'];
    let turn = 0;
    const t = local({ transcript: () => said[turn++], attention: fixed('off'), jellyfin, reply: body => heard(body) === 'It is for you' ? 'We have 120 films.' : '<silent>' });
    const entry = t.voice.skills.find(e => e.id === 'jellyfin');
    assert.equal(typeof entry.topic, 'function');
    assert.equal(entry.topic('It is for you', []), false, 'not on its own words');
    assert.equal((await t.voice.converse(new Uint8Array(200))).silent, true);
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, 'We have 120 films.');
    assert.ok(t.chats.filter(c => heard(c) === 'It is for you').some(c => (c.tools || []).some(tool => tool.function.name === 'jellyfin.search')));
});

test('one "she finished speaking" source: herSpeechEnded() tells main and the Unmute gate; every playback path calls it', () => {
    const read = file => require('node:fs').readFileSync(require('node:path').join(__dirname, '../..', file), 'utf8');
    const renderer = read('renderer.js');
    assert.match(renderer, /herSpeechEnded\(\) \{\s*window\.nodie\?\.attentionReplied\?\.\(\);\s*this\.sendSession\(\{ nodie_replied: true \}\);/);
    assert.equal((renderer.match(/attentionReplied/g) || []).length, 1, 'main is told in one place only');
    assert.equal((renderer.match(/nodie_replied/g) || []).length, 1);
    assert.match(read('modules/local-voice-session.js'), /player\.onended = \(\) => \{\s*if \(this\.player !== player\) return;[^]*?this\.renderer\.herSpeechEnded\?\.\(\)/);
    assert.match(read('modules/spoken-controls.js'), /player\.onended=\(\)=>\{release\(\);this\.renderer\.herSpeechEnded\?\.\(\);\}/);
    assert.match(renderer, /onVoiceForget\?\.\(\(\) => \{[^}]*this\.sendSession\(\{ nodie_forget: true \}\)/);
});

test('Unmute: audio dropped by the enrolment or control-only guards opens no follow-up window', async () => {
    const vm = require('node:vm');
    let replied = 0;
    const context = { window: { addEventListener() {}, nodie: { logTurn: async () => {}, attentionReplied: () => { replied++; } } }, document: { readyState: 'loading', addEventListener() {} }, console: { debug() {}, log() {}, error() {}, warn() {} }, module: { exports: {} }, setTimeout, clearTimeout, atob, Uint8Array };
    vm.runInNewContext(fs.readFileSync('renderer.js', 'utf8'), context);
    const renderer = context.module.exports;
    renderer.state.audioPlayback = { announcementBusy: () => false, beginResponse() {}, setMuted() {}, initialize: async () => {}, processAudioDelta: async () => {}, stop: async () => {}, interrupt() {} };
    const send = async data => { try { await renderer.handleRealtimeMessage(data); } catch { /* playback is not available here */ } };
    // A control-only response: the spoken control handled it, the model's audio is discarded.
    renderer.spokenControls = { event: async data => data.type === 'response.created' };
    await send({ type: 'response.created' });
    await send({ type: 'response.audio.delta', delta: 'AAAA' });
    await send({ type: 'response.audio.done' });
    assert.equal(replied, 0);
    // Guided enrolment: replies are dropped.
    renderer.spokenControls = { event: async () => false };
    renderer.enrolment = { active: true, voiceEvent() {} };
    await send({ type: 'response.created' });
    await send({ type: 'response.audio.delta', delta: 'AAAA' });
    await send({ type: 'response.audio.done' });
    assert.equal(replied, 0);
    // A spoken-control acknowledgement that played to the end does count (herSpeechEnded from SpokenControls.play).
    renderer.herSpeechEnded();
    assert.equal(replied, 1);
});

test('Unmute: a turn starts at VAD speech_started, not at its first transcribed words', async () => {
    const controls = new SpokenControls({ state: {} });
    controls.accept = async () => false;
    const realNow = Date.now;
    let now = 1000000;
    Date.now = () => now;
    try {
        await controls.event({ type: 'input_audio_buffer.speech_started' });
        now += 1800; // ASR latency before the first words
        await controls.event({ type: 'conversation.item.input_audio_transcription.delta', delta: 'open' });
        now += 500;
        assert.equal(controls.heard().sinceMs, 2300);
        // No speech_started (or a stale one from noise): the words' arrival.
        await controls.event({ type: 'input_audio_buffer.speech_started' });
        controls.text = '';
        now += 60000;
        await controls.event({ type: 'conversation.item.input_audio_transcription.delta', delta: 'go home' });
        now += 200;
        assert.equal(controls.heard().sinceMs, 200);
    } finally { Date.now = realNow; }
});

test('a silenced request and the follow-up window are forgotten on clear history, presence away and the setting off', async () => {
    let now = Date.now();
    const attention = new Attention({ state: () => 'window', now: () => now });
    const said = ['turn the lights on in the lounge', 'It is for you'];
    let turn = 0;
    const t = local({ transcript: () => said[turn++], attention, reply: '<silent>' });
    assert.equal((await t.voice.converse(new Uint8Array(200))).silent, true);
    assert.ok(t.voice.silencedRequest);
    attention.replied();
    await t.voice.clearHistory();
    assert.equal(t.voice.silencedRequest, null);
    assert.equal(t.voice.silencedAt, null);
    assert.equal(attention.repliedAt, null);
    // main.js calls forgetHeld (and tells the Unmute gate) on clear history, presence away, the setting off and leaving the screen.
    const main = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../main.js'), 'utf8');
    assert.match(main, /const result = await voice\.clearHistory\(\);\s*forgetHeld\(\);/);
    assert.match(main, /if \(value === 'away'\) forgetHeld\(\);/);
    assert.match(main, /if \(!next\.LISTEN_ON_SCREEN\) forgetHeld\(\);/);
    assert.match(main, /if \(state === 'off' && attentionSent !== null && attentionSent !== 'off'\) forgetHeld\(\);/);
    assert.match(main, /webContents\.send\('voice-forget'\)/);
});

test('"Nodie, it is for you" or push-to-talk "yes" after a silenced request still answers that request (local)', async () => {
    for (const [answer, options] of [['Nodie, it is for you', {}], ['Yes', { pushToTalk: true }], ['Hey Nodie, yes it was', {}]]) {
        const said = ['turn the lights on in the lounge', answer];
        let turn = 0;
        const chats = [];
        const t = local({ transcript: () => said[turn++], attention: fixed('off'), reply: body => { chats.push(body); return heard(body) === answer ? 'Turning them on.' : '<silent>'; } });
        assert.equal((await t.voice.converse(new Uint8Array(200))).silent, true, answer);
        const result = await t.voice.converse(new Uint8Array(200), options);
        assert.equal(result.reply, 'Turning them on.', answer);
        const users = chats.at(-1).messages.filter(m => m.role === 'user').map(m => m.content);
        assert.deepEqual(users.slice(-2), ['turn the lights on in the lounge', answer], answer);
        assert.equal(t.voice.silencedRequest, null);
    }
    // Her name with a new request (not a confirmation): the held request is dropped, not answered.
    const said = ['turn the lights on in the lounge', 'Nodie, what time is it'];
    let turn = 0;
    const chats = [];
    const t = local({ transcript: () => said[turn++], attention: fixed('off'), reply: body => { chats.push(body); return heard(body) === said[1] ? 'Ten.' : '<silent>'; } });
    await t.voice.converse(new Uint8Array(200));
    await t.voice.converse(new Uint8Array(200));
    assert.ok(!chats.at(-1).messages.some(m => m.content === said[0]));
});

test('forgetHeld closes the answer window after "Was that for me?" (local); the ask cooldown is kept', async () => {
    const said = ['what about that one', 'Yes'];
    let turn = 0;
    const systems = [];
    const t = local({ transcript: () => said[turn++], attention: fixed('off'), reply: body => { systems.push(body.messages[0].content); return heard(body) === 'Yes' ? 'Sure.' : 'Was that for me?'; } });
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, 'Was that for me?');
    await t.voice.clearHistory();
    assert.equal(t.voice.lastReply, null);
    assert.ok(t.voice.clarifiedAt, 'cooldown kept');
    systems.length = 0;
    await t.voice.converse(new Uint8Array(200));
    assert.ok(!systems.some(text => /just told you the speech is for you/.test(text)), 'an unrelated "Yes" is not a confirmation');
});

// A confirmation is a whole short phrase; ordinary speech after a silenced turn never is (audio_gate.py has the same table).
const CONFIRM_CASES = [["Yes", true], ["yeah.", true], ["Yep!", true], ["Yes it was", true], ["It was", true], ["It is for you", true], ["it's for you", true], ["That was for you", true], ["I was talking to you", true], ["Yes, Nodie", true], ["Nodie, it is for you", true], ["Hey Nodie, yes it was", true], ["Yes please", true], ["It’s for you.", true], ["It's raining outside", false], ["I bought a gift for you", false], ["No, it wasn't for you", false], ["It's not for you", false], ["it is not for you", false], ["No", false], ["Never mind", false], ["Yes, it's for you. Don't make them too bright.", true], ["It is for you. Can you turn the lights on in the lounge?", true], ["Yes, what is my wallet balance?", false], ["yes it was the one I meant the other day", false], ["Nodie, turn the lights on", false], ["what time is it", false], ["Nodie, it wasn't for you", false], ["", false]];
test('confirmation is a whole-utterance match against a short list', () => {
    const { confirmsForYou } = require('../../lib/audio-gate');
    for (const [text, expected] of CONFIRM_CASES) assert.equal(confirmsForYou(text), expected, text);
    // "It's raining outside" after a silenced turn: not a confirmed turn, the held request stays discarded.
    const now = 100000;
    for (const text of ["It's raining outside", 'I bought a gift for you']) assert.notEqual(localTurnGate({ text, mediaPlaying: false, now, silencedAt: now - 2000 }).reason, 'confirmed', text);
});

// The real Unmute adapter order (prepare-audio-gate.py _nodie_user_word): the first word's delta, then speech_started.
test('Unmute replay: a speech_started after the first words is not carried into the next turn', async () => {
    const controls = new SpokenControls({ state: {} });
    const heardBy = [];
    controls.accept = async (text, heard) => { heardBy.push(heard); return false; };
    const realNow = Date.now;
    let now = 5000000;
    Date.now = () => now;
    const turn = async words => {
        await controls.event({ type: 'conversation.item.input_audio_transcription.delta', delta: '' });
        await controls.event({ type: 'conversation.item.input_audio_transcription.delta', delta: words[0] });
        await controls.event({ type: 'input_audio_buffer.speech_started' });
        for (const word of words.slice(1)) { now += 300; await controls.event({ type: 'conversation.item.input_audio_transcription.delta', delta: ' ' + word }); }
        now += 700;
        await controls.event({ type: 'conversation.item.input_audio_transcription.completed', transcript: words.join(' ') });
    };
    try {
        await turn(['what', 'about', 'the', 'news']);
        now += 25000;
        await turn(['and', 'the', 'weather']);
    } finally { Date.now = realNow; }
    assert.equal(heardBy[0].sinceMs, 1600);
    assert.equal(heardBy[1].sinceMs, 1300, 'not 25 s from the previous turn');
});

test('Unmute replay: speech over her reply while playback drains cancels the follow-up (speech_started, VAD interruption)', async () => {
    for (const cut of ['input_audio_buffer.speech_started', 'unmute.interrupted_by_vad']) {
        const vm = require('node:vm');
        let replied = 0;
        const context = { window: { addEventListener() {}, nodie: { logTurn: async () => {}, attentionReplied: () => { replied++; } } }, document: { readyState: 'loading', addEventListener() {} }, console: { debug() {}, log() {}, error() {}, warn() {} }, module: { exports: {} }, setTimeout, clearTimeout, atob, Uint8Array };
        vm.runInNewContext(fs.readFileSync('renderer.js', 'utf8'), context);
        const renderer = context.module.exports;
        let busy = false;
        renderer.state.audioPlayback = { announcementBusy: () => busy, beginResponse() {}, setMuted() {}, initialize: async () => {}, processAudioDelta: async () => {}, stop: async () => {}, interrupt() { busy = false; } };
        const send = async data => { try { await renderer.handleRealtimeMessage(data); } catch { /* playback is not available here */ } };
        await send({ type: 'response.created' });
        await send({ type: 'response.audio.delta', delta: 'AAAA' });
        busy = true;
        await send({ type: 'response.audio.done' });
        await new Promise(resolve => setTimeout(resolve, 50));
        // Real adapter order: the first word, then speech_started (which interrupts playback, clearing busy).
        await send({ type: 'conversation.item.input_audio_transcription.delta', delta: 'wait' });
        await send({ type: cut });
        await new Promise(resolve => setTimeout(resolve, 450));
        assert.equal(replied, 0, cut);
    }
});
