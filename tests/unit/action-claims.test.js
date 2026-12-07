const test = require('node:test');
const assert = require('node:assert/strict');
const { claimsAction, looksLikeRequest, confirmedChange, NOT_DONE, CANT_YET, VERBS, NAV_VERBS, PARTICLE_VERBS, SETTING_VERBS } = require('../../lib/action-claims');
const { LocalVoice } = require('../../lib/local-voice');
const corpus = require('../fixtures/action-claims.json');

const values = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'test-model' };
const config = (key, fallback) => values[key] || fallback;
const said = reply => ({ message: { content: '', tool_calls: [{ function: { name: 'respond_to_user', arguments: { reply } } }] } });

/** A local voice whose model answers with `replies` in turn; sofaScreen is a fake with a counted fast runner. */
function voiceWith(replies, { sofa = { handled: false }, screen = true, ...options } = {}) {
    const runs = [], chats = [];
    const sofaScreen = screen ? {
        available: async () => true,
        execute: async () => { throw new Error('Unexpected screen change'); },
        backgroundCommand: async () => null,
        voiceCommand: async (text, opts) => { runs.push({ text, opts }); return sofa; }
    } : undefined;
    const voice = new LocalVoice({ config, sofaScreen, nowPlaying: async () => null, ...options, fetchImpl: async (url, request) => {
        if (url.includes('/api/chat')) { chats.push(JSON.parse(request.body)); return Response.json(replies.shift()); }
        throw new Error('Unexpected request ' + url);
    } });
    return { voice, runs, chats };
}
const turn = (voice, text, options = {}) => voice.converse(null, { text, persist: false, speak: false, recall: false, ...options });

test('the corpus: action claims are found, questions, refusals, reports and chat are not (shared with action_claims.py)', () => {
    for (const text of corpus.claims) assert.equal(claimsAction(text), true, text);
    for (const text of corpus.notClaims) assert.equal(claimsAction(text), false, text);
    for (const text of corpus.requests) assert.equal(looksLikeRequest(text), true, text);
    for (const text of corpus.notRequests) assert.equal(looksLikeRequest(text), false, text);
    // The honest lines are never claims themselves.
    assert.equal(claimsAction(NOT_DONE), false);
    assert.equal(claimsAction(CANT_YET), false);
});

test('every claim verb is also a request verb (one table), and paired requests and replies are both caught', () => {
    for (const [base] of [...VERBS, ...NAV_VERBS, ...PARTICLE_VERBS, ...SETTING_VERBS]) assert.equal(looksLikeRequest(`Nodie, ${base} the TV`), true, base);
    for (const [request, reply] of corpus.pairs) {
        assert.equal(looksLikeRequest(request), true, request);
        assert.equal(claimsAction(reply), true, reply);
    }
});

test('a home device said to be on or off is a claim only after a request that named such a device (shared corpus)', () => {
    for (const [request, reply] of corpus.deviceStatePairs) {
        assert.equal(looksLikeRequest(request), true, request);
        assert.equal(claimsAction(reply, { request }), true, reply);
        assert.equal(claimsAction(reply), false, `${reply} (no request: a described state)`);
    }
    for (const [request, reply] of corpus.deviceStateNotClaims) assert.equal(claimsAction(reply, { request }), false, reply);
    assert.equal(claimsAction('The heating is on.', { request: 'Nodie, tell me a joke' }), false, 'no device in the request');
});

test('"Nodie, record the match" then "I\'ll record the match for you." with no tool gets the honest line', async () => {
    const { voice } = voiceWith([said("I'll record the match for you.")]);
    assert.equal((await turn(voice, 'Nodie, record the match')).reply, NOT_DONE);
});

test('a claim with no tool is re-routed: the user\'s words run on the fast Sofa runner and its real result is spoken', async () => {
    const logs = [];
    const { voice, runs } = voiceWith([said('Sure, opening YouTube on the TV.')], { sofa: { handled: true, action: 'open', status: 'done', say: 'YouTube is on.' }, logger: { write: (...entry) => logs.push(entry) } });
    const result = await turn(voice, 'Nodie, open YouTube');
    assert.equal(result.reply, 'YouTube is on.');
    assert.deepEqual(result.action, { kind: 'sofa', action: 'open', status: 'done' });
    assert.deepEqual(runs, [{ text: 'Nodie, open YouTube', opts: { addressed: false } }]);
    assert.deepEqual(logs.find(([, event]) => event === 'voice.action-claim'), ['info', 'voice.action-claim', { code: 'rerouted' }]);
});

test('a claim with no tool that the fast runner cannot handle is replaced with an honest line', async () => {
    const { voice, runs } = voiceWith([said('Sure, opening YouTube on the TV.')]);
    const result = await turn(voice, 'Hey nerdy, YouTube please', { pushToTalk: true });
    assert.equal(result.reply, NOT_DONE);
    assert.equal(result.action, undefined);
    assert.deepEqual(runs[0].opts, { addressed: true }, 'push-to-talk is addressed');
    // Nothing on the TV to control: the honest line says it can't be done from here.
    const none = voiceWith([said("I've turned the lights off.")], { screen: false });
    assert.equal((await turn(none.voice, 'Nodie, turn the lights off')).reply, CANT_YET);
});

test('the voice service already ran the fast runner (commandTried): no second run, just the honest line', async () => {
    const { voice, runs } = voiceWith([said('Opening YouTube now.')], { sofa: { handled: true, action: 'open', status: 'done', say: 'YouTube is on.' } });
    const result = await turn(voice, 'open YouTube', { pushToTalk: true, commandTried: true });
    assert.equal(result.reply, NOT_DONE);
    assert.deepEqual(runs, []);
});

test('a claim made after a tool acted is left alone', async () => {
    const { voice, runs } = voiceWith([{ message: { content: '', tool_calls: [{ function: { name: 'set_voice_controls', arguments: { reply: 'Done, muting the speaker.', speakerEnabled: false } } }] } }], { controlIntent: async () => true });
    const result = await turn(voice, 'Nodie, mute yourself');
    assert.equal(result.reply, 'Done, muting the speaker.');
    assert.deepEqual(result.controls, { speakerEnabled: false });
    assert.deepEqual(runs, []);
});

const screenCall = args => ({ message: { content: '', tool_calls: [{ function: { name: 'sofa_screen', arguments: args } }] } });
/** A Sofa fake that lists one tile and records every command it executes. */
function listingSofa() {
    const executed = [], runs = [];
    return { executed, runs, sofaScreen: {
        available: async () => true,
        backgroundCommand: async () => null,
        voiceCommand: async text => { runs.push(text); return { handled: false }; },
        execute: async args => { executed.push(args.action); return args.action === 'list' ? { status: 'ok', screen: 'home', tiles: [{ name: 'YouTube', type: 'app' }] } : { status: 'done', say: 'YouTube is on.' }; }
    } };
}

test('a launcher list can be followed by a screen change: list → open completes with the verified result', async () => {
    const sofa = listingSofa(), chats = [];
    const replies = [screenCall({ action: 'list' }), screenCall({ action: 'open', target: 'YouTube' })];
    const voice = new LocalVoice({ config, sofaScreen: sofa.sofaScreen, sofaIntent: async () => true, nowPlaying: async () => null, fetchImpl: async (url, request) => { chats.push(JSON.parse(request.body)); return Response.json(replies.shift()); } });
    const result = await turn(voice, 'Nodie, open YouTube');
    assert.deepEqual(sofa.executed, ['list', 'open']);
    assert.equal(result.reply, 'YouTube is on.');
    assert.deepEqual(result.action, { kind: 'sofa', action: 'open', status: 'done' });
    // The round after the list result is offered sofa_screen only.
    assert.deepEqual(chats[1].tools.map(t => t.function.name), ['sofa_screen']);
});

test('a list alone does not count as acting: a claim after it is re-routed or replaced', async () => {
    const sofa = listingSofa();
    const replies = [screenCall({ action: 'list' }), { message: { content: 'Sure, opening YouTube on the TV.' } }];
    const voice = new LocalVoice({ config, sofaScreen: sofa.sofaScreen, sofaIntent: async () => true, nowPlaying: async () => null, fetchImpl: async () => Response.json(replies.shift()) });
    const result = await turn(voice, 'Nodie, open YouTube');
    assert.deepEqual(sofa.executed, ['list'], 'nothing opened');
    assert.deepEqual(sofa.runs, ['Nodie, open YouTube'], 'the fast runner was tried');
    assert.equal(result.reply, NOT_DONE);
});

test('confirmedChange: only a write tool whose result confirms the change', () => {
    assert.equal(confirmedChange('control_home_device', JSON.stringify({ status: 'confirmed' })), true);
    assert.equal(confirmedChange('homeassistant.play_music', { status: 'confirmed' }), true);
    assert.equal(confirmedChange('request_media', { status: 'requested' }), true);
    assert.equal(confirmedChange('control_home_device', { status: 'mixed', results: [{ outcome: 'confirmed' }, { outcome: 'failed' }] }), true);
    for (const status of ['failed', 'unconfirmed', 'pending', 'not-authorized', 'unavailable', 'invalid']) assert.equal(confirmedChange('control_home_device', { status }), false, status);
    assert.equal(confirmedChange('search_media', { status: 'ok' }), false, 'a search changes nothing');
    assert.equal(confirmedChange('play_media', { status: 'handoff-pending' }), false, 'a hand-off plays nothing');
    assert.equal(confirmedChange('control_home_device', 'not json'), false);
});

/** A skill fake: one tool whose result is `out`. */
const skill = (name, out) => ({ tools: [{ type: 'function', function: { name, parameters: { type: 'object' } } }], handles: n => n === name, call: async () => JSON.stringify(out) });
const toolThenSay = (name, reply) => [{ message: { content: '', tool_calls: [{ function: { name, arguments: {} } }] } }, { message: { content: reply } }];

test('a read-only or failed skill call does not count as acting: a claim after it is still caught', async () => {
    const search = voiceWith(toolThenSay('search_media', 'Playing it now.'), { jellyfin: skill('search_media', { status: 'ok', results: [{ name: 'Bluey' }] }) });
    assert.equal((await turn(search.voice, 'Nodie, play Bluey')).reply, NOT_DONE);
    const failed = voiceWith(toolThenSay('control_home_device', "I've turned the lights off."), { homeAssistant: skill('control_home_device', { status: 'failed' }) });
    assert.equal((await turn(failed.voice, 'Nodie, turn the kitchen lights off for me')).reply, NOT_DONE);
});

test('a confirmed change from a write tool lets the reply stand', async () => {
    const done = voiceWith(toolThenSay('control_home_device', "I've turned the lights off."), { homeAssistant: skill('control_home_device', { status: 'confirmed' }) });
    const result = await turn(done.voice, 'Nodie, turn the kitchen lights off for me');
    assert.equal(result.reply, "I've turned the lights off.");
    assert.deepEqual(done.runs, []);
});

/** A volume fake: reads are "Volume 40%", changes "Volume 50%"; the fast parser never takes the turn. */
const volumeFake = (applied = []) => ({ voiceCommand: async () => ({ handled: false }), apply: async request => { applied.push(request.action); return request.action === 'get' ? { status: 'ok', say: 'Volume 40%' } : { status: 'done', say: 'Volume 50%' }; } });
const volumeCall = args => ({ message: { content: '', tool_calls: [{ function: { name: 'set_volume', arguments: args } }] } });

test('set_volume: a confirmed change is acting, a read is the verified line, a refused change still gets the guard', async () => {
    const applied = [];
    const up = voiceWith([volumeCall({ action: 'up' })], { volume: volumeFake(applied) });
    const changed = await turn(up.voice, 'Nodie, turn it up');
    assert.equal(changed.reply, 'Volume 50%');
    assert.deepEqual(up.runs, []);
    const read = voiceWith([volumeCall({ action: 'get' })], { volume: volumeFake(applied) });
    assert.equal((await turn(read.voice, 'Nodie, what is the volume?')).reply, 'Volume 40%');
    // Not addressed by name: the change is refused, so "I've turned the volume up." is not true.
    const refused = voiceWith([volumeCall({ action: 'up' }), { message: { content: "I've turned the volume up." } }], { volume: volumeFake(applied) });
    assert.equal((await turn(refused.voice, 'turn the volume up please')).reply, NOT_DONE);
    assert.deepEqual(applied, ['up', 'get'], 'the refused change never ran');
});

test('a claim needs an actionable target: explanatory and chatty replies with action verbs are never claims', () => {
    for (const text of corpus.conversational) {
        for (const request of [undefined, 'Can you show me an example of a metaphor?', 'Nodie, open YouTube']) assert.equal(claimsAction(text, { request }), false, `${request} | ${text}`);
    }
    // "it/that/this" counts when the request named a target, or the verb only ever acts on a device.
    assert.equal(claimsAction('Opening it now.', { request: 'Nodie, open YouTube' }), true);
    assert.equal(claimsAction('Opening it now.', { request: 'Can you open up about your day?' }), false);
    assert.equal(claimsAction("I've paused it."), true);
    // A known tile or app name from Sofa's list is a target too.
    assert.equal(claimsAction("I'll play Bluey for you.", { names: ['Bluey'] }), true);
    assert.equal(claimsAction("I'll play Bluey for you."), false);
});

test('"Can you show me an example of a metaphor?" keeps the whole answer; a known Sofa tile name still counts', async () => {
    const reply = "Sure, let me show you an example: 'Time is a thief.'";
    const { voice, runs } = voiceWith([said(reply)]);
    assert.equal((await turn(voice, 'Can you show me an example of a metaphor?')).reply, reply);
    assert.deepEqual(runs, []);
    const warm = voiceWith([said("I'll open Cot Watch for you.")]);
    warm.voice.sofaScreen.cache = { at: Date.now(), state: { tiles: [{ name: 'Cot Watch' }] } };
    assert.equal((await turn(warm.voice, 'Nodie, open Cot Watch')).reply, NOT_DONE);
});

test('a request that acts on nothing (a story, an example, an explanation) never has its reply replaced', async () => {
    for (const [request, reply] of corpus.conversationalPairs) {
        assert.equal(looksLikeRequest(request), false, request);
        const { voice, runs } = voiceWith([said(reply)]);
        assert.equal((await turn(voice, request)).reply, reply, request);
        assert.deepEqual(runs, [], request);
    }
    // A generic completion still counts under an actionable request.
    const { voice } = voiceWith([said('There you go.')]);
    assert.equal((await turn(voice, 'Nodie, open YouTube')).reply, NOT_DONE);
});

test('a claim-like reply to a question that asked for nothing is left alone (general advice, descriptions)', async () => {
    for (const [ask, reply] of [['What helps concentration?', 'Playing chess improves concentration.'], ['How can we save energy?', 'Turning off unused lights saves energy.'], ["What's on?", 'Bluey is now playing on the TV.'], ['How was the match?', 'Done and dusted, a great win.']]) {
        const { voice, runs } = voiceWith([said(reply)]);
        assert.equal((await turn(voice, ask)).reply, reply, ask);
        assert.deepEqual(runs, [], ask);
    }
});

test('normal chat is untouched and never runs a screen command', async () => {
    for (const reply of ['It is Thursday.', 'Bluey is playing on the TV right now.', 'Shall I open YouTube?', "I can't open apps on the TV yet."]) {
        const { voice, runs } = voiceWith([said(reply)]);
        assert.equal((await turn(voice, 'Nodie, what day is it?')).reply, reply);
        assert.deepEqual(runs, [], reply);
    }
});

test('the system prompt forbids saying an action is happening unless a tool did it', () => {
    const prompt = require('node:fs').readFileSync(require('node:path').join(__dirname, '../../SYSTEM-PROMPT.md'), 'utf8');
    assert.match(prompt, /Never say you are doing something, or have done it, unless a tool did it in this turn and confirmed it\./);
});
