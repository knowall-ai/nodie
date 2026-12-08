// Unit-test fakes for the kit's transport are honoured only once this test module is loaded.
require('../../unmute-service/kit/testing.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { wakeLeads, nameLed, wakeReading } = require('../../lib/home-command');
const { LocalVoice } = require('../../lib/local-voice');

test('wake leads: a misheard wake phrase is offered dropped; never a question word, article, negation or prohibition', () => {
    assert.deepEqual(wakeLeads('Hey, no dear, turn off the lights in the lounge.'), ['turn off the lights in the lounge.']);
    assert.deepEqual(wakeLeads('Hey naughty, turn off the lights in the lounge'), ['turn off the lights in the lounge']);
    assert.deepEqual(wakeLeads('Hey Nadia lights off in the lounge'), ['lights off in the lounge']);
    // Unmarked and unknown: every reading, so Assist must agree on them (lib/home-assist.js).
    assert.deepEqual(wakeLeads('Hey no dear lights off'), ['lights off', 'no dear lights off'], 'never a lone "no" dropped');
    assert.deepEqual(wakeLeads('Hey kitchen lights off'), ['lights off', 'kitchen lights off']);
    assert.deepEqual(wakeLeads('Hey the kitchen lights off'), ['the kitchen lights off']);
    assert.deepEqual(wakeLeads('Hey Nodie, who switched the lights off'), ['who switched the lights off']);
    assert.deepEqual(wakeLeads('Hey no, turn off the lights in the lounge'), [], 'a lone "no" is an answer');
    assert.deepEqual(wakeLeads('Hey Nodie. Bedroom. Lights off'), ['Bedroom. Lights off'], 'the lead stops at its first full stop');
    assert.deepEqual(wakeLeads('Hey Nod.ie, lights off'), ['lights off']);
    assert.deepEqual(wakeLeads('Hey Nodie kitchen, lights off'), ['kitchen, lights off'], 'her name ends the lead: the kitchen is kept');
    // Whether the dropped lead was her name: only then may a roomless reading take this TV's room (lib/home-assist.js).
    assert.equal(nameLed('Hey Nodie, lights off'), true); assert.equal(nameLed('Hey kitchen, lights off'), false);
    assert.equal(nameLed('Hey no dear lights off'), false); assert.equal(nameLed('lights off'), false); assert.equal(nameLed(null), false);
    for (const text of ["Hey, no dear, don't turn off the lights", 'Hey nobody, never switch off the lamp', 'turn off the lights', '', null]) assert.deepEqual(wakeLeads(text), [], String(text));
});

const wav = () => { const b = Buffer.alloc(44); b.write('RIFF'); return b; };
const haTool = { type: 'function', function: { name: 'control_home_device', parameters: { type: 'object', properties: {} } } };
const say = reply => Response.json({ message: { tool_calls: [{ function: { name: 'respond_to_user', arguments: { reply } } }] } });

function localVoice({ homeAssistant, values = {}, chat = () => say('Model reply.') }) {
    const requests = [], logs = [];
    const config = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://127.0.0.1:11434', LOCAL_LLM_MODEL: 'test-model', THINK_MODE: 'never', ...values };
    const voice = new LocalVoice({ config: (k, d) => config[k] ?? d, logger: { write: (level, event, fields = {}) => logs.push({ level, event, ...fields }) }, homeAssistant, fetchImpl: async (url, options) => {
        if (url.includes('/api/chat')) { requests.push(JSON.parse(options.body)); return chat(JSON.parse(options.body)); }
        return new Response(wav());
    } });
    const push = (text, extra = {}) => voice.converse(null, { text, pushToTalk: true, persist: false, speak: false, controls: false, history: [], ...extra });
    return { voice, requests, logs, push };
}
// A Home Assistant skill whose Assist answers with result (null: not handled), recording what it was asked.
const fakeSkill = result => {
    const calls = [];
    return { calls, tools: () => [haTool], handles: name => name === 'control_home_device', call: async () => '{}', assist: async (text, ctx) => { calls.push({ text, ctx }); return typeof result === 'function' ? result(text, ctx) : result; } };
};

test('local voice: an Assist answer is spoken with no model turn, and answered again for a repeat', async () => {
    const skill = fakeSkill({ say: 'Turned off the lights' });
    const v = localVoice({ homeAssistant: skill });
    assert.equal((await v.push('turn off the lights in the lounge')).reply, 'Turned off the lights');
    assert.equal(v.requests.length, 0, 'no model call');
    assert.equal(skill.calls[0].text, 'turn off the lights in the lounge');
    assert.equal(skill.calls[0].ctx.how, 'push-to-talk'); assert.equal(skill.calls[0].ctx.turn.how, 'push-to-talk');
    assert.ok(v.logs.some(l => l.event === 'voice.stage' && l.stage === 'home-assistant'));
    const ask = () => v.voice.converse(null, { text: 'turn the lounge lights off', pushToTalk: true, speak: false, controls: false });
    assert.equal((await ask()).reply, 'Turned off the lights'); assert.equal((await ask()).reply, 'Turned off the lights');
    assert.ok(!v.logs.some(l => l.event === 'voice.repeat-suppressed'));
});

test('local voice: not handled by Assist goes to the model, which is offered control_home_device on push and wake turns', async () => {
    for (const woken of [false, true]) {
        const v = localVoice({ homeAssistant: fakeSkill(null) });
        assert.equal((await v.push('could you make it a bit darker in the lounge', { woken })).reply, 'Model reply.');
        assert.equal(v.requests.length, 1);
        assert.ok(v.requests[0].tools.some(t => t.function.name === 'control_home_device'), `woken ${woken}`);
    }
    const thrown = localVoice({ homeAssistant: { ...fakeSkill(null), assist: async () => { throw new Error('boom'); } } });
    assert.equal((await thrown.push('turn off the lights')).reply, 'Model reply.', 'an error is the model\'s turn, never "done"');
});

test('local voice: her name is not sent to Assist; a wake turn carries its readings and wake score; other speech is left alone', async () => {
    const skill = fakeSkill(null);
    const v = localVoice({ homeAssistant: skill });
    await v.voice.converse(null, { text: 'Nodie, switch on the kitchen lamp', speak: false, persist: false });
    assert.equal(skill.calls.at(-1).text, 'switch on the kitchen lamp'); assert.equal(skill.calls.at(-1).ctx.how, 'named');
    await v.push('Hey, no dear, turn off the lights in the lounge.', { woken: true, wakeScore: 0.9 });
    assert.deepEqual(skill.calls.at(-1).ctx.leads, ['turn off the lights in the lounge.']);
    assert.equal(skill.calls.at(-1).ctx.how, 'wake'); assert.equal(skill.calls.at(-1).ctx.wakeScore, 0.9);
    assert.equal(skill.calls.at(-1).ctx.nameLed, false, 'an unknown lead is not her name');
    await v.push('Hey kitchen, lights off', { woken: true });
    assert.deepEqual(skill.calls.at(-1).ctx.leads, ['lights off']); assert.equal(skill.calls.at(-1).ctx.nameLed, false);
    await v.push('Hey Nodie, turn off the lights in the lounge.', { woken: true });
    assert.equal(skill.calls.at(-1).text, 'turn off the lights in the lounge.'); assert.equal(skill.calls.at(-1).ctx.wakeScore, null);
    const roomed = localVoice({ homeAssistant: skill, values: { NODIE_ROOM: 'Lounge' } });
    await roomed.push('lights off');
    assert.equal(skill.calls.at(-1).ctx.room, 'Lounge', "this TV's room goes with the request");
    const calls = skill.calls.length;
    await v.voice.converse(null, { text: 'turn the lounge lights off', speak: false, persist: false }).catch(() => {});
    assert.equal(skill.calls.length, calls, 'not addressed: Assist is never asked');
});

test('local voice: a change waiting for "yes" belongs to the next turn only, gated or not', async () => {
    const waiting = { text: 'open the blind', intent: 'HassTurnOn', ids: ['cover.lounge_blind'], value: null, at: Date.now() };
    let pending = waiting;
    const skill = { ...fakeSkill(null), takePending: () => { const p = pending; pending = null; return p; } };
    const v = localVoice({ homeAssistant: skill });
    // Unaddressed speech while something plays is gated (returns early); it still takes the waiting change.
    await v.voice.converse(null, { text: 'no', speak: false, persist: false }).catch(() => {});
    assert.equal(pending, null, 'taken by the gated turn');
    await v.push('yes');
    assert.equal(skill.calls.at(-1).ctx.pending, null, 'nothing left for a later yes');
    pending = waiting;
    await v.push('yes');
    assert.deepEqual(skill.calls.at(-1).ctx.pending, waiting, 'the very next addressed turn gets it');
    await v.voice.converse(null, { text: 'what was that', transcribeOnly: true, speak: false, persist: false }).catch(() => {});
});

test('local voice: a skipped Assist says why, codes only', async () => {
    const none = localVoice({ homeAssistant: { tools: () => [], handles: () => false, call: async () => assert.fail('not called') } });
    await none.push('Hey Nodie, turn off the lights in the lounge.', { woken: true });
    assert.deepEqual(none.logs.filter(l => l.event === 'home-fast.skipped').map(({ code, source }) => ({ code, source })), [{ code: 'no-skill', source: 'wake' }]);
    assert.equal(none.logs.find(l => l.event === 'voice.tools').outcome, 'no-home', 'Home Assistant not set up: visible in the trace');
    const other = localVoice({ homeAssistant: fakeSkill(null) });
    await other.voice.converse(null, { text: 'turn off the lights in the lounge', speak: false, persist: false }).catch(() => {});
    assert.ok(!other.logs.some(l => l.event === 'home-fast.skipped'), 'unaddressed speech is not logged');
    assert.doesNotMatch(JSON.stringify(none.logs.filter(l => l.event === 'home-fast.skipped')), /lights|lounge/);
});

test('every model call, the thinking pass too, logs the tools it was offered and called: names only, never words', async () => {
    const logs = [], requests = [];
    const config = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://127.0.0.1:11434', LOCAL_LLM_MODEL: 'qwen3.5:9b', THINK_MODE: 'always' };
    const library = { name: 'jellyfin_library_counts', description: 'Count the films in the library.', parameters: { type: 'object', properties: {} } };
    const jellyfin = { tools: () => [{ type: 'function', function: library }], handles: name => name === library.name, call: async () => '{}' };
    const voice = new LocalVoice({ config: (k, d) => config[k] ?? d, jellyfin, homeAssistant: fakeSkill(null), logger: { write: (level, event, fields = {}) => logs.push({ event, ...fields }) }, fetchImpl: async (url, options) => {
        if (url.includes('/api/chat')) { requests.push(JSON.parse(options.body)); return say('You have 412 films.'); }
        return new Response(wav());
    } });
    await voice.converse(null, { text: 'how many films are in Jellyfin?', pushToTalk: true, woken: true, persist: false, speak: false, controls: false, history: [] });
    const traced = logs.filter(l => l.event === 'voice.model-tools');
    assert.deepEqual(traced.map(l => l.pass), requests.map(r => r.think ? 'think' : 'fast'), 'one line per model call');
    assert.ok(traced.some(l => l.pass === 'think'), 'the thinking pass is traced');
    for (const line of traced) {
        assert.equal(line.source, 'wake');
        assert.ok(line.offered.includes('jellyfin_library_counts'), JSON.stringify(line.offered));
        assert.equal(line.count, line.offered.length);
        assert.ok(line.skills.includes('jellyfin'), JSON.stringify(line.skills));
        assert.deepEqual(line.called, ['respond_to_user']);
    }
    assert.doesNotMatch(JSON.stringify(traced), /films|412/i, 'names only, never the words');
});

test('the trace logs a called tool only by an offered name: a made-up name is "?"', async () => {
    const logs = [];
    const config = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://127.0.0.1:11434', LOCAL_LLM_MODEL: 'test-model', THINK_MODE: 'never' };
    let first = true;
    const voice = new LocalVoice({ config: (k, d) => config[k] ?? d, homeAssistant: fakeSkill(null), logger: { write: (level, event, fields = {}) => logs.push({ event, ...fields }) }, fetchImpl: async url => {
        if (!url.includes('/api/chat')) return new Response(wav());
        if (first) { first = false; return Response.json({ message: { tool_calls: [{ function: { name: 'secret_birthday_plans', arguments: {} } }, { function: { name: 'respond_to_user', arguments: { reply: 'Hello.' } } }] } }); }
        return say('Hello.');
    } });
    // The turn itself may fail on the made-up tool; only the trace matters here.
    await voice.converse(null, { text: 'hello there', pushToTalk: true, persist: false, speak: false, controls: false, history: [] }).catch(() => {});
    const traced = logs.filter(l => l.event === 'voice.model-tools');
    assert.ok(traced.length >= 1);
    assert.deepEqual(traced[0].called, ['?', 'respond_to_user']);
    assert.doesNotMatch(JSON.stringify(logs.filter(l => l.event === 'voice.model-tools')), /secret|birthday/);
});

test('wake reading: a word the voice service dropped that is not her name stays as heard, and never takes this TV\'s room', async () => {
    assert.deepEqual(wakeReading('lights off', 'Hey north, lights off'), { text: 'north, lights off', leads: ['lights off'], nameLed: false, dropped: true });
    assert.deepEqual(wakeReading('lights off', 'Hey Nodie, lights off'), { text: 'lights off', leads: ['lights off'], nameLed: true, dropped: false });
    assert.deepEqual(wakeReading('lights off', 'Hey naughty, lights off'), { text: 'lights off', leads: ['lights off'], nameLed: true, dropped: false });
    // A curly apostrophe (as the voice service leaves it) compares equal to the straight one: "north" is still seen as dropped.
    const curly = wakeReading('let’s dim the lights', 'Hey north, let’s dim the lights');
    assert.equal(curly.dropped, true); assert.equal(curly.text, "north, let's dim the lights");
    // Both ways through LocalVoice and the real Assist checks: only her own name lets the room-less words take the room.
    const { HomeAssistantSkill } = require('../../lib/home-assistant-skill');
    const asked = [];
    const skill = { ...fakeSkill(null), assist: async (text, ctx) => { asked.push({ text, leads: ctx.leads, nameLed: ctx.nameLed, droppedWord: ctx.droppedWord, room: ctx.room }); return null; } };
    const v = localVoice({ homeAssistant: skill, values: { NODIE_ROOM: 'Lounge' } });
    await v.push('lights off', { woken: true, heard: 'Hey north, lights off' });
    assert.deepEqual(asked.at(-1), { text: 'north, lights off', leads: ['lights off'], nameLed: false, droppedWord: true, room: 'Lounge' });
    await v.push('Hey Nodie, lights off', { woken: true, heard: 'Hey Nodie, lights off' });
    assert.deepEqual(asked.at(-1), { text: 'lights off', leads: ['lights off'], nameLed: true, droppedWord: false, room: 'Lounge' });
    assert.ok(HomeAssistantSkill);
});

test('negated reads every phrasing of a negation, whatever stands in the apostrophe or between the words', () => {
    const { negated } = require('../../lib/home-command');
    for (const text of ["don't", 'don′t', 'don‛t', 'don＇t', 'donʹt', 'don t', 'don-t', 'dont', "do n't", 'mustn′t', 'won t', "needn't", "shan't", "shouldn't", "can't", 'cannot', "didn't", 'should not', 'need not', "let's not", "you're not to", 'please not', 'under no circumstances', 'avoid', 'avoiding', 'stop turning', 'nobody', 'no need', 'no need, to', 'Do. Not.', 'do - not', 'do... not', 'do  not', 'do\nnot', 'do\u00a0not', 'no\u00a0need', 'must\u00a0not', 'you must, not', 'never', 'not now']) assert.equal(negated(`${text} turn the lights off`), true, JSON.stringify(text));
    for (const text of ['turn off the lights in the lounge', 'no dear, turn off the lights', 'stop the blind', 'open the blind', 'dot the lights', 'turn on the lights at noon']) assert.equal(negated(text), false, text);
});
