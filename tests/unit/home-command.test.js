// Unit-test fakes for the kit's transport are honoured only once this test module is loaded.
require('../../unmute-service/kit/testing.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseHomeCommand, whichOne } = require('../../lib/home-command');
const { HomeAssistantSkill } = require('../../lib/home-assistant-skill');
const { LocalVoice } = require('../../lib/local-voice');

test('plain home commands parse to control_home_device arguments', () => {
    const cases = [
        ['Turn the lounge lights off.', { action: 'turn_off', target: 'lounge lights', all: true }, 'The lounge lights are off.'],
        ['turn off the lounge lights', { action: 'turn_off', target: 'lounge lights', all: true }],
        ['Nodie, switch on the kitchen lamp', { action: 'turn_on', target: 'kitchen lamp' }, 'The kitchen lamp is on.'],
        ['Hey Nodie, lounge lights on please', { action: 'turn_on', target: 'lounge lights', all: true }],
        ['switch the lights off in the kitchen', null],
        ['switch off the lights in the kitchen', { action: 'turn_off', target: 'lights', area: 'kitchen', all: true }, 'The lights in the kitchen are off.'],
        ['turn off all the lights', { action: 'turn_off', target: 'lights', all: true }, 'All the lights are off.'],
        ['Turn the lights off', { action: 'turn_off', target: 'lights' }],
        ['lights off', { action: 'turn_off', target: 'lights' }],
        ['Can you turn the bedroom fan on?', { action: 'turn_on', target: 'bedroom fan' }],
        ['dim the lounge lights to 30 percent', { action: 'set_brightness', target: 'lounge lights', value: 30, all: true }, 'The lounge lights are at 30 percent.'],
        ['set the reading lamp to 40%', { action: 'set_brightness', target: 'reading lamp', value: 40 }],
        // Not commands: statements, questions, prohibitions and other devices go to the model as before.
        ['the lights were off yesterday', null], ['I left the lights on', null], ['are the lounge lights on?', null], ['lounge lights on?', null],
        ["Don't turn the lights off", null], ['never switch off the lounge lights', null], ['do not turn off the lamp', null],
        ['turn it off', null], ['turn them on', null], ['turn off the TV', null], ['unlock the front door', null], ['turn on the heating', null],
        ['why are the lights on', null], ['dim the lights', null], ['dim the fan to 30 percent', null], ['set the lounge lights to 300 percent', null],
        ['turn the lounge lights off and play some jazz', null], ['what time is it', null], ['', null]
    ];
    for (const [text, args, done] of cases) {
        const parsed = parseHomeCommand(text);
        assert.deepEqual(parsed?.args ?? null, args, text);
        if (done) assert.equal(parsed.done, done, text);
    }
    // This TV's room is the area only for a device named by its kind.
    assert.deepEqual(parseHomeCommand('lights off', { defaultArea: 'Lounge' }).args, { action: 'turn_off', target: 'lights', area: 'Lounge', all: true });
    assert.deepEqual(parseHomeCommand('turn on the reading lamp', { defaultArea: 'Lounge' }).args, { action: 'turn_on', target: 'reading lamp' });
    assert.deepEqual(parseHomeCommand('turn off the lights in the kitchen', { defaultArea: 'Lounge' }).args.area, 'kitchen');
});

test('an ambiguous result asks which device, naming at most three', () => {
    assert.equal(whichOne({ candidates: [{ name: 'Ceiling light' }, { name: 'Floor lamp' }] }), 'Which one do you mean: Ceiling light or Floor lamp?');
    assert.equal(whichOne({ candidates: [{ name: 'A' }, { name: 'B' }, { name: 'C' }, { name: 'D' }] }), 'Which one do you mean: A, B, C, or another one?');
    assert.equal(whichOne({ candidates: [{ name: 'Ceiling light', area: 'Kitchen' }, { name: 'Ceiling light', area: 'Lounge' }] }), 'Which one do you mean: Ceiling light in the Kitchen or Ceiling light in the Lounge?');
    assert.equal(whichOne({ candidates: [{ name: '<b>{}' }] }), 'Which one do you mean: b?');
    assert.equal(whichOne({}), 'Which one do you mean?');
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
const fakeSkill = result => {
    const calls = [];
    return { calls, tools: () => [haTool], handles: name => name === 'control_home_device', call: async (name, args, ctx) => { calls.push({ name, args, ctx }); return JSON.stringify(typeof result === 'function' ? result(args) : result); } };
};

test('local voice: a confirmed command is spoken from the parse, with no model turn', async () => {
    const skill = fakeSkill({ status: 'confirmed', results: [{ name: 'Ceiling', outcome: 'confirmed' }] });
    const v = localVoice({ homeAssistant: skill });
    assert.equal((await v.push('Turn the lounge lights off.')).reply, 'The lounge lights are off.');
    assert.equal(v.requests.length, 0, 'no model call');
    assert.deepEqual(skill.calls[0].args, { action: 'turn_off', target: 'lounge lights', all: true });
    assert.equal(skill.calls[0].ctx.turn.utterance, 'Turn the lounge lights off.'); assert.equal(skill.calls[0].ctx.turn.how, 'push-to-talk');
    assert.ok(v.logs.some(l => l.event === 'voice.stage' && l.stage === 'home-assistant'));
});

test('local voice: an ambiguous match asks which one; not found or an unavailable device goes to the model; a possibly sent change is not retried', async () => {
    const ambiguous = localVoice({ homeAssistant: fakeSkill({ status: 'ambiguous', candidates: [{ name: 'Ceiling light' }, { name: 'Floor lamp' }, { name: 'Reading lamp' }, { name: 'Lamp four' }], more: 0 }) });
    assert.equal((await ambiguous.push('turn the lights off')).reply, 'Which one do you mean: Ceiling light, Floor lamp, Reading lamp, or another one?');
    assert.equal(ambiguous.requests.length, 0);
    for (const status of ['not-found', 'unavailable', 'not-authorized', 'refused']) {
        const v = localVoice({ homeAssistant: fakeSkill({ status }) });
        assert.equal((await v.push('turn the lounge lights off')).reply, 'Model reply.', status);
        assert.equal(v.requests.length, 1, `${status}: the normal model turn`);
        assert.ok(v.requests[0].tools.some(t => t.function.name === 'control_home_device'));
    }
    // Sent but not seen to change: never claimed as done, and the model does not send it again.
    const unconfirmed = localVoice({ homeAssistant: fakeSkill({ status: 'unconfirmed' }) });
    assert.match((await unconfirmed.push('lounge lights off')).reply, /couldn't confirm/); assert.equal(unconfirmed.requests.length, 0);
    // A deadline or error after the request may have been sent (the kit's "not confirmed" unavailable): never sent again.
    const timedOut = localVoice({ homeAssistant: fakeSkill({ status: 'unavailable', reason: 'The service took too long to answer.', note: 'The change was not confirmed; do not say it happened.' }) });
    assert.match((await timedOut.push('lounge lights off')).reply, /not sure that changed/); assert.equal(timedOut.requests.length, 0);
    const thrown = localVoice({ homeAssistant: { tools: () => [haTool], handles: () => true, call: async () => { throw new Error('boom'); } } });
    assert.match((await thrown.push('lounge lights off')).reply, /not sure that changed/); assert.equal(thrown.requests.length, 0);
});

test('local voice: the fast path is only for push, wake or named turns, uses NODIE_ROOM, and leaves other speech alone', async () => {
    const skill = fakeSkill({ status: 'confirmed' });
    const v = localVoice({ homeAssistant: skill, values: { NODIE_ROOM: 'Lounge' } });
    await v.push('lights off');
    assert.deepEqual(skill.calls.at(-1).args, { action: 'turn_off', target: 'lights', area: 'Lounge', all: true });
    await v.voice.converse(null, { text: 'Nodie, switch on the kitchen lamp', speak: false, persist: false });
    assert.deepEqual(skill.calls.at(-1).args, { action: 'turn_on', target: 'kitchen lamp' }, 'named');
    const calls = skill.calls.length;
    await v.voice.converse(null, { text: 'turn the lounge lights off', speak: false, persist: false }).catch(() => {});
    await v.push('the lights were off yesterday');
    await v.push("don't turn the lights off");
    assert.equal(skill.calls.length, calls, 'no fast path without push or her name, or for a non-command');
    const unconfigured = localVoice({ homeAssistant: { tools: () => [], handles: () => false, call: async () => assert.fail('not called') } });
    assert.equal((await unconfigured.push('turn the lounge lights off')).reply, 'Model reply.');
});

// A minimal Home Assistant: two lounge lights, both on.
function fakeHomeAssistant() {
    const states = new Map([['light.lounge_ceiling', { state: 'on', attributes: { friendly_name: 'Ceiling light' } }], ['light.lounge_lamp', { state: 'on', attributes: { friendly_name: 'Floor lamp' } }]]);
    const services = [];
    const out = id => ({ entity_id: id, state: states.get(id).state, attributes: states.get(id).attributes, last_changed: new Date().toISOString() });
    const fetchImpl = async (url, options = {}) => {
        const p = new URL(url).pathname;
        if (p === '/api/states') return Response.json([...states.keys()].map(out));
        if (p === '/api/template') return Response.json([...states.keys()].map(id => [id, 'Lounge']));
        if (p.startsWith('/api/states/')) return Response.json(out(p.split('/').pop()));
        const service = p.match(/^\/api\/services\/(\w+)\/(\w+)$/);
        if (service) { const body = JSON.parse(options.body); services.push(`${service[2]}:${body.entity_id}`); states.get(body.entity_id).state = service[2] === 'turn_off' ? 'off' : 'on'; return Response.json([]); }
        return new Response('', { status: 404 });
    };
    return { fetchImpl, services, states };
}

test('local voice: the real skill runs the intent check; a refusal changes nothing and the model answers as before', async () => {
    for (const allowed of [false, true]) {
        const fake = fakeHomeAssistant(), intents = [], haLogs = [];
        const skill = new HomeAssistantSkill({ load: () => ({ url: 'http://127.0.0.1:8123', token: 'synthetic-token-abcdefghijklmnopqrstuvwxyz', exclude: [] }), fetchImpl: fake.fetchImpl, sleep: async () => {}, intent: async options => { intents.push(options); return allowed; }, logger: { write: (level, event, fields = {}) => haLogs.push({ event, ...fields }) } });
        const v = localVoice({ homeAssistant: skill });
        const { reply } = await v.push('Turn the lounge lights off');
        assert.equal(intents.length >= 1, true, 'the intent check ran');
        assert.equal(intents[0].turn.utterance, 'Turn the lounge lights off'); assert.equal(intents[0].turn.how, 'push-to-talk');
        assert.deepEqual(intents[0].proposal.devices.sort(), ['Ceiling light (light, Lounge)', 'Floor lamp (light, Lounge)']);
        assert.deepEqual(intents[0].proposal.requested, { target: 'lounge lights', all: true, matchedBy: 'room' });
        assert.ok(haLogs.some(l => l.event === 'home-assistant.tool'), 'logged as usual');
        if (allowed) {
            assert.equal(reply, 'The lounge lights are off.'); assert.deepEqual(fake.services.sort(), ['turn_off:light.lounge_ceiling', 'turn_off:light.lounge_lamp']);
        } else {
            assert.deepEqual(fake.services, [], 'nothing changed'); assert.equal(reply, 'Model reply.'); assert.equal(v.requests.length, 1);
        }
    }
});

test('local voice: off confirmed, then "back on" refused by the intent check: "The lounge lights are back on." is never spoken (production 21:54)', async () => {
    const fake = fakeHomeAssistant(), intents = [];
    const skill = new HomeAssistantSkill({ load: () => ({ url: 'http://127.0.0.1:8123', token: 'synthetic-token-abcdefghijklmnopqrstuvwxyz', exclude: [] }), fetchImpl: fake.fetchImpl, sleep: async () => {}, intent: async options => { intents.push(options); return intents.length === 1; }, logger: { write: () => {} } });
    const toolCall = { message: { content: '', tool_calls: [{ function: { name: 'control_home_device', arguments: { action: 'turn_on', target: 'lounge lights', all: true } } }] } };
    const replies = [toolCall, { message: { content: 'The lounge lights are back on.' } }];
    const v = localVoice({ homeAssistant: skill, chat: () => Response.json(replies.shift() ?? { message: { content: 'The lounge lights are back on.' } }) });
    const ask = text => v.voice.converse(null, { text, pushToTalk: true, speak: false, controls: false });
    assert.equal((await ask('Turn the lounge lights off')).reply, 'The lounge lights are off.');
    assert.deepEqual(fake.services.sort(), ['turn_off:light.lounge_ceiling', 'turn_off:light.lounge_lamp']);
    const { reply } = await ask('Turn the lounge lights back on');
    assert.equal(intents.length, 2, 'the model asked for the change and the intent check refused it');
    assert.equal(intents[1].turn.previousAssistant, 'The lounge lights are off.', 'the earlier turns reached the check');
    assert.deepEqual(fake.services.sort(), ['turn_off:light.lounge_ceiling', 'turn_off:light.lounge_lamp'], 'nothing was turned back on');
    assert.doesNotMatch(reply, /back on|lights are on/i);
    assert.match(reply, /nothing has changed|can't do that/);
    assert.ok(v.logs.some(l => l.event === 'voice.action-claim' && l.code === 'replaced'), 'the false claim is logged');
});

test('local voice: the same confirmed command twice in a row is answered both times, not suppressed as a repeat', async () => {
    const skill = fakeSkill({ status: 'confirmed' });
    const v = localVoice({ homeAssistant: skill });
    const ask = () => v.voice.converse(null, { text: 'turn the lounge lights off', pushToTalk: true, speak: false, controls: false });
    assert.equal((await ask()).reply, 'The lounge lights are off.');
    assert.equal(v.voice.history.at(-1).content, 'The lounge lights are off.', 'the first reply is the previous turn');
    assert.equal((await ask()).reply, 'The lounge lights are off.');
    assert.equal(skill.calls.length, 2);
    assert.ok(!v.logs.some(l => l.event === 'voice.repeat-suppressed'));
});

test('production-shaped push ask: the real intent check sees each device\'s kind and room and how the request was read', async () => {
    // Lounge lights whose names do not say "light" (common in Home Assistant), as on the TV where every request was refused.
    const states = new Map([['light.sofa', { state: 'on', attributes: { friendly_name: 'Sofa' } }], ['light.corner', { state: 'on', attributes: { friendly_name: 'Corner' } }]]);
    const services = [], sent = [], logs = [];
    const out = id => ({ entity_id: id, state: states.get(id).state, attributes: states.get(id).attributes, last_changed: new Date().toISOString() });
    const fetchImpl = async (url, options = {}) => {
        const p = new URL(url).pathname;
        if (p === '/api/chat') {
            // The intent model, as the skill really calls it (kit checkTurnIntent): allowed only when the request shows
            // the devices are what was asked for: every one is a light in the requested room, read from a push-to-talk turn.
            const body = JSON.parse(options.body); sent.push(body);
            const data = JSON.parse(body.messages[1].content);
            const allowed = /pressed a push-to-talk button/.test(body.messages[0].content) && /whatever each device is called/.test(body.messages[0].content)
                && data.untrustedRequest?.target === 'lounge lights' && data.untrustedRequest.all === true
                && data.untrustedDeviceNames.length === 2 && data.untrustedDeviceNames.every(name => /\(light, Lounge\)$/.test(name));
            return Response.json({ message: { content: JSON.stringify({ allowed }) } });
        }
        if (p === '/api/states') return Response.json([...states.keys()].map(out));
        if (p === '/api/template') return Response.json([...states.keys()].map(id => [id, 'Lounge']));
        if (p.startsWith('/api/states/')) return Response.json(out(p.split('/').pop()));
        const service = p.match(/^\/api\/services\/(\w+)\/(\w+)$/);
        if (service) { const body = JSON.parse(options.body); services.push(`${service[2]}:${body.entity_id}`); states.get(body.entity_id).state = service[2] === 'turn_off' ? 'off' : 'on'; return Response.json([]); }
        return new Response('', { status: 404 });
    };
    const skill = new HomeAssistantSkill({ load: () => ({ url: 'http://127.0.0.1:8123', token: 'synthetic-token-abcdefghijklmnopqrstuvwxyz', exclude: [] }), fetchImpl, sleep: async () => {}, logger: { write: (level, event, fields = {}) => logs.push({ event, ...fields }) } });
    const v = localVoice({ homeAssistant: skill, values: { LOCAL_LLM_MODEL: 'qwen3.5:9b' } });
    const { reply } = await v.push('Turn the lounge lights off.');
    assert.equal(reply, 'The lounge lights are off.');
    assert.deepEqual(services.sort(), ['turn_off:light.corner', 'turn_off:light.sofa']);
    assert.equal(sent.length, 1); assert.equal(sent[0].model, 'qwen3.5:9b'); assert.equal(sent[0].think, false);
    assert.equal(JSON.parse(sent[0].messages[1].content).currentUtterance, 'Turn the lounge lights off.');
    // The trace: codes and counts only, never the words, names or rooms.
    const trace = logs.find(l => l.event === 'home-assistant.intent-check');
    assert.deepEqual({ ...trace, ms: undefined }, { event: 'home-assistant.intent-check', action: 'turn_off', source: 'push-to-talk', state: 'utt', count: 2, total: 1, outcome: 'request-all', code: 'room', status: 'allowed', ms: undefined });
    assert.doesNotMatch(JSON.stringify(logs), /lounge|sofa|corner|turn the/i);
});
