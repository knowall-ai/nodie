// Unit-test fakes for the kit's transport are honoured only once this test module is loaded.
require('../../unmute-service/kit/testing.cjs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { HomeAssist, decide, readPreview, YES } = require('../../lib/home-assist');
const { HomeAssistantSkill } = require('../../lib/home-assistant-skill');
const recorded = require('../fixtures/home-assist.json');

/**
 * Home Assistant as recorded (tests/fixtures/home-assist.json): states and areas over REST, Assist's debug preview over
 * the WebSocket, and /api/conversation/process. `alias: false` answers the lounge sentence as before the area alias.
 */
// previewMode (preview failures): 'silent' never answers, 'fail' answers success: false, 'close' closes the socket.
// preview: text => the debug result to answer instead of the recorded one.
// unit: Home Assistant's own temperature unit (GET /api/config); null answers nothing.
function fakeHome({ alias = true, process: override, previewMode = null, preview: previewOverride = null, unit = '°C' } = {}) {
    const sent = { previews: [], processed: [], services: [] };
    const caseFor = text => recorded.cases[!alias && text === 'turn off the lights in the lounge' ? 'turn off the lights in the lounge (no alias)' : text] || recorded.cases['tell me a joke'];
    const fetchImpl = async (url, options = {}) => {
        const p = new URL(url).pathname;
        if (p === '/api/config') return unit === null ? new Response('', { status: 500 }) : Response.json({ unit_system: { temperature: unit } });
        if (p === '/api/states') return Response.json(recorded.states.map(({ area, ...s }) => s));
        if (p === '/api/template') return Response.json(recorded.states.map(s => [s.entity_id, s.area]));
        if (p === '/api/conversation/process') {
            const body = JSON.parse(options.body); sent.processed.push(body);
            return Response.json(override ? override(body) : caseFor(body.text).process);
        }
        if (p.startsWith('/api/services/')) { sent.services.push(p); return Response.json([]); }
        return new Response('', { status: 404 });
    };
    class FakeSocket extends EventEmitter {
        constructor(url, options) {
            super(); this.url = url; this.options = options;
            setImmediate(() => this.emit('message', Buffer.from(JSON.stringify({ type: 'auth_required' }))));
        }
        send(raw) {
            const msg = JSON.parse(raw);
            const reply = value => setImmediate(() => this.emit('message', Buffer.from(JSON.stringify(value))));
            if (msg.type === 'auth') return reply(msg.access_token === TOKEN ? { type: 'auth_ok' } : { type: 'auth_invalid' });
            if (msg.type === 'conversation/agent/homeassistant/debug') {
                sent.previews.push(msg);
                if (previewMode === 'silent') return;
                if (previewMode === 'close') return setImmediate(() => this.emit('close'));
                if (previewMode === 'fail') return reply({ id: msg.id, type: 'result', success: false, error: { code: 'unknown_error' } });
                reply({ id: msg.id, type: 'result', success: true, result: previewOverride ? previewOverride(msg.sentences[0]) : caseFor(msg.sentences[0]).preview });
            }
        }
        terminate() { this.emit('close'); }
    }
    return { fetchImpl, FakeSocket, sent };
}
const TOKEN = 'synthetic-token-abcdefghijklmnopqrstuvwxyz';
function assistant({ alias, allowed = true, process, exclude = [], previewMode, preview, unit } = {}) {
    const home = fakeHome({ alias, process, previewMode, preview, unit }), intents = [], logs = [];
    const skill = new HomeAssistantSkill({ load: () => ({ url: 'http://127.0.0.1:8123', token: TOKEN, exclude }), fetchImpl: home.fetchImpl, WebSocketImpl: home.FakeSocket, sleep: async () => {},
        intent: async options => { intents.push(options); return typeof allowed === 'function' ? allowed(options) : allowed; }, logger: { write: (level, event, fields = {}) => logs.push({ event, ...fields }) } });
    const ask = (text, extra = {}) => skill.assist(text, { how: 'push-to-talk', turn: { utterance: text, how: extra.how || 'push-to-talk' }, ollamaUrl: 'http://127.0.0.1:11434', model: 'test-model', ...extra });
    return { skill, ask, intents, logs, sent: home.sent };
}

test('action_done: Assist acts only after the preview and the intent check, and its own words are spoken', async () => {
    const a = assistant();
    assert.deepEqual(await a.ask('turn off the lights in the lounge'), { say: 'Turned off the lights' });
    assert.equal(a.sent.previews.length, 1); assert.equal(a.sent.previews[0].language, 'en');
    assert.deepEqual(a.sent.processed, [{ text: 'turn off the lights in the lounge', language: 'en', agent_id: 'conversation.home_assistant' }]);
    assert.equal(a.intents.length, 1);
    assert.deepEqual(a.intents[0].proposal.devices.sort(), ['Corner (light, Living Room)', 'Sofa (light, Living Room)']);
    assert.equal(a.intents[0].proposal.action, 'turn_off');
    assert.deepEqual(a.sent.services, [], 'Nod.ie sends no service calls of its own');
    assert.ok(a.logs.some(l => l.event === 'home-assist' && l.code === 'action-done' && l.count === 2));
    assert.doesNotMatch(JSON.stringify(a.logs.filter(l => l.event === 'home-assist')), /lounge|sofa|corner|lights/i, 'codes only');
});

test('"lounge" resolves once the area alias exists; before it, the model answers and nothing is sent', async () => {
    const before = assistant({ alias: false });
    assert.equal(await before.ask('turn off the lights in the lounge'), null);
    assert.equal(before.sent.processed.length, 0); assert.equal(before.intents.length, 0);
    const after = assistant({ alias: true });
    assert.deepEqual(await after.ask('turn off the lights in the lounge'), { say: 'Turned off the lights' });
    // The room Assist resolved is passed under its Home Assistant name, found by room.
    assert.deepEqual(after.intents[0].proposal.requested, { target: 'light', area: 'Living Room', all: true, matchedBy: 'room' });
});

test('query_answer is spoken; no_intent_match and no_valid_targets go to the model', async () => {
    const a = assistant();
    assert.deepEqual(await a.ask('what is the temperature in the lounge'), { say: '20 °C' });
    assert.equal(a.intents.length, 0, 'reading needs no intent check');
    const none = assistant();
    assert.equal(await none.ask('tell me a joke'), null);
    assert.equal(none.sent.processed.length, 0, 'no match in the preview: Assist is never asked to act');
    const targets = assistant();
    assert.equal(await targets.ask('turn on the kettle'), null, 'no_valid_targets from Assist: the model answers');
    assert.ok(targets.logs.some(l => l.code === 'fallback' && l.outcome === 'no_valid_targets'));
});

test('media players: Assist never acts on them, even listed but not matched; the model answers with its own tools', async () => {
    for (const text of ['turn off the tv', 'turn off everything in the lounge']) {
        const a = assistant();
        assert.equal(await a.ask(text), null, text);
        assert.equal(a.sent.processed.length, 0, text); assert.equal(a.intents.length, 0);
        assert.ok(a.logs.some(l => l.code === 'refused' && l.outcome === 'media'));
    }
});

test('locks: no lock control by voice; refused aloud (lock-disabled) on push-to-talk, wake and named turns', async () => {
    for (const text of ['lock the front door', 'unlock the front door']) {
        for (const how of ['push-to-talk', 'wake', 'named']) {
            const a = assistant();
            const out = await a.ask(text, { how, wakeScore: 0.99 });
            assert.match(out.say, /don't control locks/, `${text} (${how})`);
            assert.equal(a.sent.processed.length, 0); assert.equal(a.intents.length, 0, 'never even checked');
            assert.ok(a.logs.some(l => l.code === 'refused' && l.outcome === 'lock-disabled'));
        }
    }
    // Nor as a "yes" to anything: there is never a lock confirmation.
    const a = assistant();
    await a.ask('unlock the front door', { how: 'named' });
    assert.equal(await a.ask('yes', { how: 'named' }), null);
    assert.equal(a.sent.processed.length, 0);
});

test('covers: opening needs push-to-talk or a yes, and never an unsure wake', async () => {
    for (const wakeScore of [null, 0.3]) {
        const wake = assistant();
        assert.match((await wake.ask('open the blind', { how: 'wake', wakeScore })).say, /press the button/);
        assert.equal(wake.sent.processed.length, 0);
    }
    const push = assistant();
    assert.deepEqual(await push.ask('open the blind'), { say: 'Opened' });
    // A confident wake or her name: asked first; a yes does it; anything else drops it.
    const named = assistant();
    assert.equal((await named.ask('open the blind', { how: 'named' })).say, 'Open the Blind, are you sure?');
    assert.equal(named.sent.processed.length, 0);
    assert.deepEqual(await named.ask('yes', { how: 'named' }), { say: 'Opened' });
    assert.equal(named.sent.processed[0].text, 'open the blind');
    const dropped = assistant();
    await dropped.ask('open the blind', { how: 'wake', wakeScore: 0.95 });
    assert.equal(await dropped.ask('tell me a joke', { how: 'named' }), null);
    assert.equal(await dropped.ask('yes', { how: 'named' }), null, 'the pending change was dropped');
    assert.equal(dropped.sent.processed.length, 0);
    // Local voice takes it at the start of every turn: a turn that does not reach Assist drops it.
    const elsewhere = assistant();
    await elsewhere.ask('open the blind', { how: 'named' });
    assert.ok(elsewhere.skill.takePending());
    assert.equal(await elsewhere.ask('yes', { how: 'named', pending: null }), null);
    assert.equal(elsewhere.sent.processed.length, 0);
    // Home Assistant reading the same words differently by the time of the yes (another intent or value): nothing done.
    for (const changed of [{ intent: 'HassTurnOff' }, { value: 50 }]) {
        const moved = assistant();
        await moved.ask('open the blind', { how: 'named' });
        const pending = moved.skill.takePending();
        assert.match((await moved.ask('yes', { how: 'named', pending: { ...pending, ...changed } })).say, /no longer matches/, JSON.stringify(changed));
        assert.equal(moved.sent.processed.length, 0);
    }
    // The yes itself on an unsure wake is not enough.
    const unsureYes = assistant();
    await unsureYes.ask('open the blind', { how: 'named' });
    // Nothing is kept for a retry, so she asks for the whole request again, never just "press the button to confirm".
    assert.match((await unsureYes.ask('yes', { how: 'wake', wakeScore: null })).say, /nothing was changed\. Press the button and ask again/);
    assert.equal(unsureYes.sent.processed.length, 0);
    assert.equal(unsureYes.skill.takePending(), null, 'no change left waiting');
    assert.equal(await unsureYes.ask('yes', { how: 'push-to-talk' }), null, 'a pressed yes afterwards confirms nothing');
    assert.equal(unsureYes.sent.processed.length, 0);
});

test('the intent check refusing, or Home Assistant acting on something not checked, is never spoken as done', async () => {
    // Not authorised: nothing is sent, and the model answers as before.
    const refused = assistant({ allowed: false });
    assert.equal(await refused.ask('turn off the lights in the lounge'), null);
    assert.equal(refused.sent.processed.length, 0);
    assert.ok(refused.logs.some(l => l.code === 'refused' && l.outcome === 'intent'));
    // A cold chat model is loaded before the check (ctx.warm), and only when a check runs.
    const order = [];
    const warmed = assistant({ allowed: () => { order.push('check'); return true; } });
    await warmed.ask('turn off the lights in the lounge', { warm: async () => order.push('warm') });
    await warmed.ask('tell me a joke', { warm: async () => order.push('warm') });
    assert.deepEqual(order, ['warm', 'check']);
    const surprise = assistant({ process: () => ({ response: { response_type: 'action_done', speech: { plain: { speech: 'Done' } }, data: { success: [{ type: 'entity', id: 'light.sofa' }, { type: 'entity', id: 'media_player.tv' }], failed: [] } } }) });
    assert.match((await surprise.ask('turn off the lights in the lounge')).say, /can't confirm what changed/);
    assert.ok(surprise.logs.some(l => l.code === 'mismatch'));
    // An error after it started, or no answer at all: it may have changed, so never "nothing changed".
    const failed = assistant({ process: () => ({ response: { response_type: 'error', speech: { plain: { speech: 'Oops' } }, data: { code: 'failed_to_handle' } } }) });
    assert.match((await failed.ask('turn off the lights in the lounge')).say, /couldn't confirm whether the Sofa and Corner changed/);
    const lost = assistant({ process: () => { throw new Error('dropped'); } });
    assert.match((await lost.ask('turn off the lights in the lounge')).say, /couldn't confirm whether/);
    assert.ok(lost.logs.some(l => l.code === 'failed' && l.outcome === 'lost'));
});

test('a woken turn led by her misheard name acts on the words after it; any other lead is never previewed', async () => {
    const a = assistant();
    assert.deepEqual(await a.ask('turn off the lights in the lounge', { how: 'wake', wakeScore: null, heard: 'Hey no dear turn off the lights in the lounge' }), { say: 'Turned off the lights' });
    assert.equal(a.sent.processed[0].text, 'turn off the lights in the lounge');
    const other = assistant();
    assert.equal(await other.ask('something, turn off the lights in the lounge', { how: 'wake', heard: 'Hey something, turn off the lights in the lounge' }), null);
    assert.equal(other.sent.previews.length, 0);
});

test('switched off (HA_ASSIST=0) or not set up: never asked', async () => {
    const home = fakeHome();
    const off = new HomeAssistantSkill({ load: () => ({ url: 'http://127.0.0.1:8123', token: TOKEN, exclude: [] }), fetchImpl: home.fetchImpl, WebSocketImpl: home.FakeSocket, assistEnabled: () => false });
    assert.equal(await off.assist('turn off the lights in the lounge', {}), null);
    const none = new HomeAssistantSkill({ load: () => null, WebSocketImpl: home.FakeSocket });
    assert.equal(await none.assist('turn off the lights in the lounge', {}), null);
    assert.equal(home.sent.previews.length, 0);
});

test('decide: the rule table', () => {
    const e = (domain, extra = {}) => ({ id: `${domain}.x`, domain, name: 'X', ...extra });
    const risk = () => null;
    const d = (entities, intent, more = {}) => decide({ intent, entities, risk, how: 'push-to-talk', ...more });
    assert.equal(d([e('light')], 'HassTurnOff').kind, 'act');
    assert.equal(d([e('light')], 'HassTurnOff', { how: 'wake', wakeScore: null }).kind, 'act', 'lights from any wake');
    assert.equal(d([e('media_player')], 'HassTurnOff').code, 'media');
    assert.equal(d([e('fan')], 'HassTurnOff').code, 'domain');
    assert.equal(d([e('light'), e('switch')], 'HassTurnOff').code, 'mixed');
    for (const how of ['push-to-talk', 'wake', 'named']) for (const intent of ['HassTurnOn', 'HassTurnOff']) {
        assert.equal(d([e('lock')], intent, { how, wakeScore: 1, confirmed: true }).code, 'lock-disabled', `${intent} ${how}`);
    }
    assert.equal(d([e('light'), e('lock')], 'HassTurnOff').code, 'lock-disabled', 'a lock among other devices');
    assert.equal(d([e('cover')], 'HassTurnOn', { how: 'wake', wakeScore: 0.79 }).code, 'unsure-wake');
    assert.equal(d([e('cover')], 'HassTurnOn', { how: 'wake', wakeScore: 0.8 }).kind, 'confirm');
    assert.equal(d([e('cover')], 'HassTurnOn', { how: 'named', confirmed: true }).kind, 'act');
    assert.equal(d([e('switch')], 'HassTurnOn', { how: 'wake', wakeScore: null }).kind, 'act', 'switches from any wake');
    assert.equal(d([e('climate')], 'HassTurnOff', { how: 'named' }).kind, 'act');
    assert.equal(d([e('cover')], 'HassTurnOff', { how: 'named' }).kind, 'act', 'closing a blind needs no yes');
    assert.equal(d([e('cover')], 'HassTurnOff', { how: 'wake', wakeScore: null }).code, 'unsure-wake');
    assert.equal(d([e('light')], 'HassTurnOff', { risk: () => 'essential' }).code, 'essential');
    assert.equal(d([], 'HassTurnOff').kind, 'fallback');
    assert.equal(d([e('cover')], 'HassSetPosition', { how: 'named' }).kind, 'confirm', 'a position can open it');
    assert.equal(d([e('climate')], 'HassClimateSetTemperature', { value: 21 }).kind, 'act');
    assert.equal(d([e('climate')], 'HassClimateSetTemperature', { value: 60 }).code, 'value');
    assert.equal(d([e('climate')], 'HassClimateSetTemperature').code, 'value', 'no readable temperature');
    assert.equal(d(Array.from({ length: 11 }, (_, i) => e('light', { id: `light.l${i}` })), 'HassTurnOff').code, 'too-many');
    assert.equal(d([e('switch', { id: 'switch.a' }), e('switch', { id: 'switch.b' })], 'HassTurnOff').code, 'switches');
    assert.equal(d([e('switch', { id: 'switch.a', attributes: { device_class: 'outlet' } }), e('switch', { id: 'switch.b', attributes: { device_class: 'outlet' } })], 'HassTurnOff').kind, 'act');
    assert.ok(YES.test('yes please') && YES.test('Yeah, go ahead.') && YES.test('Yes, Nodie.') && !YES.test("yes, but don't") && !YES.test('no'));
    for (const qualified of ['yes, but only in ten minutes', 'yes, the back door', 'yes and the lights', 'sure, later']) assert.ok(!YES.test(qualified), qualified);
});

test('readPreview: no match, too many targets, odd ids and numeric values', () => {
    assert.equal(readPreview({ results: [null] }).match, false);
    assert.equal(readPreview({}).match, false);
    const many = Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`light.l${i}`, { matched: true }]));
    assert.equal(readPreview({ results: [{ intent: { name: 'HassTurnOff' }, targets: many, match: true }] }).match, false);
    assert.equal(readPreview({ results: [{ intent: { name: 'HassTurnOff' }, targets: { 'bad id': { matched: true } }, match: true }] }).match, false);
    const set = readPreview({ results: [{ intent: { name: 'HassLightSet' }, slots: { brightness: '50%' }, details: { brightness: { value: 50 } }, targets: { 'light.a': { matched: true }, 'light.b': { matched: false } }, match: true }] });
    assert.deepEqual([set.value, set.targets, set.listed], [50, ['light.a'], ['light.a', 'light.b']]);
});

test('production-shaped: the real intent check (the kit\'s model call) allows the Assist proposal for a push ask', async () => {
    const home = fakeHome(), sent = [], logs = [];
    const fetchImpl = async (url, options = {}) => {
        if (new URL(url).pathname !== '/api/chat') return home.fetchImpl(url, options);
        // The intent model, as the skill really calls it: allowed only for a push-to-talk turn whose devices are the lights
        // in the room Assist resolved, found by room.
        const body = JSON.parse(options.body); sent.push(body);
        const data = JSON.parse(body.messages[1].content);
        const allowed = /pressed a push-to-talk button/.test(body.messages[0].content) && data.untrustedRequest?.matchedBy === 'room' && data.untrustedRequest.all === true
            && data.untrustedDeviceNames.length === 2 && data.untrustedDeviceNames.every(name => /\(light, Living Room\)$/.test(name));
        return Response.json({ message: { content: JSON.stringify({ allowed }) } });
    };
    const skill = new HomeAssistantSkill({ load: () => ({ url: 'http://127.0.0.1:8123', token: TOKEN, exclude: [] }), fetchImpl, WebSocketImpl: home.FakeSocket, sleep: async () => {}, logger: { write: (level, event, fields = {}) => logs.push({ event, ...fields }) } });
    const text = 'turn off the lights in the lounge';
    assert.deepEqual(await skill.assist(text, { how: 'push-to-talk', turn: { utterance: text, how: 'push-to-talk' }, ollamaUrl: 'http://127.0.0.1:11434', model: 'qwen3.5:9b' }), { say: 'Turned off the lights' });
    assert.equal(sent.length, 1); assert.equal(sent[0].model, 'qwen3.5:9b');
    assert.equal(JSON.parse(sent[0].messages[1].content).currentUtterance, text);
    assert.equal(home.sent.processed.length, 1);
    const trace = logs.find(l => l.event === 'home-assistant.intent-check');
    assert.deepEqual([trace.action, trace.source, trace.code, trace.status, trace.count], ['turn_off', 'push-to-talk', 'room', 'allowed', 2]);
    assert.doesNotMatch(JSON.stringify(logs), /lounge|sofa|corner|living/i);
});

test('queries: an excluded entity stays private; a sentence trigger (an owner automation) is never run', async () => {
    const home = fakeHome();
    const skill = new HomeAssistantSkill({ load: () => ({ url: 'http://127.0.0.1:8123', token: TOKEN, exclude: ['climate.*'] }), fetchImpl: home.fetchImpl, WebSocketImpl: home.FakeSocket, sleep: async () => {} });
    assert.equal(await skill.assist('what is the temperature in the lounge', { how: 'push-to-talk', turn: {} }), null);
    assert.equal(home.sent.processed.length, 0);
    // The debug command reports a matched sentence trigger as { match: true, source: 'trigger' } with no intent.
    const { readPreview } = require('../../lib/home-assist');
    assert.equal(readPreview({ results: [{ match: true, source: 'trigger', sentence_template: 'party time' }] }).match, false);
    // The closest intent with unmatched entities is not a match.
    assert.equal(readPreview({ results: [{ intent: { name: 'HassTurnOff' }, slots: {}, targets: {}, match: false }] }).match, false);
});

test('"lights off" with no room: this TV\'s room (NODIE_ROOM), never the whole home; without a room, the model decides', async () => {
    const roomless = assistant();
    assert.equal(await roomless.ask('lights off'), null);
    assert.equal(roomless.sent.processed.length, 0); assert.equal(roomless.intents.length, 0);
    assert.ok(roomless.logs.some(l => l.code === 'fallback' && l.outcome === 'no-room'));
    const here = assistant();
    assert.deepEqual(await here.ask('lights off', { room: 'Living Room' }), { say: 'Turned off the lights' });
    assert.deepEqual(here.sent.previews.map(p => p.sentences[0]), ['lights off', 'lights off in the Living Room']);
    assert.equal(here.sent.processed[0].text, 'lights off in the Living Room');
    // A lead that was not her name may have been the room ("Hey kitchen, lights off"): never this TV's room, room set or
    // not (never previewed at all); her own name in front ("Hey Nodie, lights off") still means this TV's room.
    for (const room of ['Living Room', '']) {
        const lead = assistant();
        assert.equal(await lead.ask('kitchen, lights off', { how: 'wake', wakeScore: 0.9, room, heard: 'Hey kitchen, lights off' }), null, `room "${room}"`);
        assert.equal(lead.sent.previews.length, 0); assert.equal(lead.sent.processed.length, 0); assert.equal(lead.intents.length, 0);
        assert.ok(lead.logs.some(l => l.code === 'fallback' && l.outcome === 'unknown-lead'));
    }
    const named = assistant();
    assert.deepEqual(await named.ask('lights off', { how: 'wake', wakeScore: 0.9, room: 'Living Room', nameLed: true, heard: 'Hey Nodie, lights off' }), { say: 'Turned off the lights' });
    assert.equal(named.sent.processed[0].text, 'lights off in the Living Room');
    // A room that Assist does not know: nothing is sent.
    const unknown = assistant();
    assert.equal(await unknown.ask('lights off', { room: 'Attic' }), null);
    assert.equal(unknown.sent.processed.length, 0);
});

test('a lock excluded from Nod.ie, or named with no room, is still refused aloud as lock-disabled, never left to the model', async () => {
    const excluded = assistant({ exclude: ['lock.front_door'] });
    for (const text of ['lock the front door', 'unlock the front door']) {
        const out = await excluded.ask(text, { how: 'named' });
        assert.match(out?.say || '', /don't control locks/, text);
    }
    assert.equal(excluded.sent.processed.length, 0); assert.equal(excluded.intents.length, 0);
    assert.ok(excluded.logs.some(l => l.code === 'refused' && l.outcome === 'lock-disabled'));
    // "Lock the doors": no room and no name, so it would otherwise go to the model (no-room); a lock is refused first.
    const doors = { results: [{ intent: { name: 'HassTurnOn' }, slots: { domain: 'lock' }, details: {}, targets: { 'lock.front_door': { matched: true } }, match: true }] };
    const roomless = assistant({ preview: () => doors });
    assert.match((await roomless.ask('lock the doors', { how: 'wake', wakeScore: 0.95 }))?.say || '', /don't control locks/);
    assert.equal(roomless.sent.processed.length, 0); assert.equal(roomless.intents.length, 0);
});

test('weather, time and date: never sent to Home Assistant; the existing routes (Met Office, her clock) answer', async () => {
    const a = assistant();
    for (const text of ["what's the weather tomorrow", 'will it rain today', 'what time is it', "what's the date"]) assert.equal(await a.ask(text), null, text);
    assert.equal(a.sent.previews.length, 0, 'not even previewed'); assert.equal(a.sent.processed.length, 0);
    assert.ok(a.logs.some(l => l.code === 'fallback' && l.outcome === 'own-route'));
    // Worded otherwise, Assist still matches one of them: the model's turn, and Assist is never asked to answer it.
    for (const intent of ['HassGetWeather', 'HassGetCurrentTime', 'HassGetCurrentDate']) {
        const b = assistant({ preview: () => ({ results: [{ intent: { name: intent }, slots: {}, details: {}, targets: {}, match: true }] }) });
        assert.equal(await b.ask('how is it looking out there'), null, intent);
        assert.equal(b.sent.previews.length, 1); assert.equal(b.sent.processed.length, 0, intent);
    }
});

test('readPreview: only an explicit match counts; action_done naming no device is never spoken as done', async () => {
    const result = match => ({ results: [{ intent: { name: 'HassTurnOff' }, slots: { area: 'Living Room' }, targets: { 'light.sofa': { matched: true } }, ...(match === undefined ? {} : { match }) }] });
    assert.equal(readPreview(result(undefined)).match, false, 'no match field');
    assert.equal(readPreview(result('true')).match, false, 'not the boolean true');
    assert.equal(readPreview(result(true)).match, true);
    // Home Assistant reports done, listing only an area (no entity): unconfirmed, whatever its speech says.
    const areaOnly = assistant({ process: () => ({ response: { response_type: 'action_done', speech: { plain: { speech: 'Turned off the lights' } }, data: { success: [{ type: 'area', id: 'living_room' }], failed: [] } } }) });
    const out = await areaOnly.ask('turn off the lights in the lounge');
    assert.match(out.say, /couldn't confirm whether/);
    assert.ok(areaOnly.logs.some(l => l.code === 'failed' && l.outcome === 'no-entities'));
    const none = assistant({ process: () => ({ response: { response_type: 'action_done', speech: { plain: { speech: 'Done' } }, data: {} } }) });
    assert.match((await none.ask('turn off the lights in the lounge')).say, /couldn't confirm whether/);
});

test('preview failures (timeout, auth_invalid, success false, socket closed): the model answers and nothing is processed', async () => {
    const run = async ({ previewMode, token = TOKEN }) => {
        const home = fakeHome({ previewMode }), logs = [], checks = [];
        const skill = new HomeAssistantSkill({ load: () => ({ url: 'http://127.0.0.1:8123', token, exclude: [] }), fetchImpl: home.fetchImpl, WebSocketImpl: home.FakeSocket, sleep: async () => {} });
        const assist = new HomeAssist({ ha: skill.client(), WebSocketImpl: home.FakeSocket, previewMs: 50, logger: { write: (level, event, fields = {}) => logs.push({ event, ...fields }) } });
        const out = await assist.handle('turn off the lights in the lounge', { how: 'push-to-talk', authorize: async () => { checks.push(1); return true; } });
        return { out, home, logs, checks };
    };
    const cases = { timeout: { previewMode: 'silent' }, 'auth_invalid': { token: 'synthetic-wrong-token-abcdefghijklmnopqrstuvwxyz' }, 'success false': { previewMode: 'fail' }, 'socket closed': { previewMode: 'close' } };
    for (const [name, options] of Object.entries(cases)) {
        const { out, home, logs, checks } = await run(options);
        assert.equal(out, null, name);
        assert.equal(home.sent.processed.length, 0, `${name}: no process call`);
        assert.equal(checks.length, 0, `${name}: no intent check`);
        if (name === 'timeout') assert.ok(logs.some(l => l.code === 'preview-timeout'));
        if (name === 'auth_invalid') assert.ok(logs.some(l => l.code === 'preview-unauthorized'));
    }
});

test('a floor ("the lights downstairs") is a place of its own: never narrowed to this TV\'s room, and not sent to the model for want of one', async () => {
    const downstairs = { results: [{ intent: { name: 'HassTurnOff' }, slots: { floor: 'Downstairs', domain: 'light' }, details: {}, targets: { 'light.sofa': { matched: true }, 'light.corner': { matched: true } }, match: true }] };
    for (const room of ['Bedroom', '']) {
        const a = assistant({ preview: () => downstairs, process: () => ({ response: { response_type: 'action_done', speech: { plain: { speech: 'Turned off the lights' } }, data: { success: [{ type: 'entity', id: 'light.sofa' }, { type: 'entity', id: 'light.corner' }], failed: [] } } }) });
        assert.deepEqual(await a.ask('turn off the lights downstairs', { room }), { say: 'Turned off the lights' }, `room "${room}"`);
        assert.equal(a.sent.previews.length, 1, 'previewed once, never again "in the" room');
        assert.equal(a.sent.processed[0].text, 'turn off the lights downstairs');
    }
});

test('a question that lists no entity is never processed: there is nothing for the readable check to check', async () => {
    for (const intent of ['HassGetState', 'HassClimateGetTemperature']) {
        const a = assistant({ preview: () => ({ results: [{ intent: { name: intent }, slots: {}, details: {}, targets: {}, match: true }] }) });
        assert.equal(await a.ask('is anything on'), null, intent);
        assert.equal(a.sent.processed.length, 0, intent);
        assert.ok(a.logs.some(l => l.code === 'refused' && l.outcome === 'query-no-entities'));
    }
});

test('a light colour or colour temperature is never set through Assist: the intent check sees only brightness, so the model answers', async () => {
    const lightSet = slots => ({ results: [{ intent: { name: 'HassLightSet' }, slots: { area: 'Living Room', ...slots }, details: {}, targets: { 'light.sofa': { matched: true } }, match: true }] });
    for (const slots of [{ color: 'red' }, { temperature: 2700 }]) {
        const a = assistant({ preview: () => lightSet(slots) });
        assert.equal(await a.ask('make the lounge lights warmer'), null, JSON.stringify(slots));
        assert.equal(a.sent.processed.length, 0); assert.equal(a.intents.length, 0);
        assert.ok(a.logs.some(l => l.code === 'fallback' && l.outcome === 'unchecked-setting'));
    }
    // Brightness alone still goes through the intent check, with its value.
    const dim = assistant({ preview: () => lightSet({ brightness: 30 }), process: () => ({ response: { response_type: 'action_done', speech: { plain: { speech: 'Brightness set' } }, data: { success: [{ type: 'entity', id: 'light.sofa' }], failed: [] } } }) });
    assert.deepEqual(await dim.ask('dim the lounge lights to 30 percent'), { say: 'Brightness set' });
    assert.equal(dim.intents[0].proposal.action, 'set_light'); assert.equal(dim.intents[0].proposal.value, 30);
});

test('a word the voice service dropped ("Hey north, lights off"): even when the words as heard match with no room, never this TV\'s room', async () => {
    // Assist matches "north, lights off" itself, with no area or name: the reading as heard, yet still never the Lounge.
    const roomless = { results: [{ intent: { name: 'HassTurnOff' }, slots: { domain: 'light' }, details: {}, targets: { 'light.sofa': { matched: true } }, match: true }] };
    const a = assistant({ preview: () => roomless });
    assert.equal(await a.ask('lights off', { how: 'wake', wakeScore: 0.95, room: 'Living Room', nameLed: false, heard: 'Hey north, lights off' }), null);
    assert.equal(a.sent.previews.length, 0, 'never previewed');
    assert.equal(a.sent.processed.length, 0); assert.equal(a.intents.length, 0);
    assert.ok(a.logs.some(l => l.code === 'fallback' && l.outcome === 'unknown-lead'));
    // Without the dropped word the same room-less match takes the room.
    const b = assistant({ preview: text => /in the Living Room$/.test(text) ? { results: [{ ...roomless.results[0], slots: { domain: 'light', area: 'Living Room' } }] } : roomless, process: () => ({ response: { response_type: 'action_done', speech: { plain: { speech: 'Turned off the lights' } }, data: { success: [{ type: 'entity', id: 'light.sofa' }], failed: [] } } }) });
    assert.deepEqual(await b.ask('lights off', { room: 'Living Room' }), { say: 'Turned off the lights' });
});

test('a light setting readPreview drops (an object colour, an odd slot name) still sends the change to the model', async () => {
    for (const slots of [{ color: { r: 255, g: 0, b: 0 } }, { 'Color-Name': 'red' }]) {
        const a = assistant({ preview: () => ({ results: [{ intent: { name: 'HassLightSet' }, slots: { area: 'Living Room', ...slots }, details: {}, targets: { 'light.sofa': { matched: true } }, match: true }] }) });
        assert.equal(await a.ask('make the lounge lights red'), null, JSON.stringify(slots));
        assert.equal(a.sent.processed.length, 0); assert.equal(a.intents.length, 0);
    }
});

test('a temperature in Fahrenheit (or any unit but Celsius) is never set through Assist: the 5-35 degree check is in Celsius', async () => {
    const setTo = (extra = {}) => ({ results: [{ intent: { name: 'HassClimateSetTemperature' }, slots: { area: 'Living Room', temperature: 30, ...extra.slots }, details: { temperature: { value: 30 }, ...extra.details }, targets: { 'climate.heating': { matched: true } }, match: true }] });
    for (const [text, extra] of [['set the lounge to 30 degrees fahrenheit', { details: { temperature_unit: { value: 'F', text: 'fahrenheit' } } }], ['set the lounge to 30°F', { slots: { temperature_unit: 'F' } }], ['set the lounge to 30 degrees fahrenheit', {}]]) {
        const a = assistant({ preview: () => setTo(extra) });
        assert.equal(await a.ask(text), null, `${text} ${JSON.stringify(extra)}`);
        assert.equal(a.sent.processed.length, 0); assert.equal(a.intents.length, 0);
        assert.ok(a.logs.some(l => l.code === 'fallback' && l.outcome === 'temperature-unit'));
    }
    assert.equal(readPreview(setTo({ details: { temperature_unit: { value: 'C' } } })).unit, 'C');
});

test('a temperature with no unit is in Home Assistant\'s own unit: set only when that is Celsius', async () => {
    const setTo = () => ({ results: [{ intent: { name: 'HassClimateSetTemperature' }, slots: { area: 'Living Room', temperature: 21 }, details: { temperature: { value: 21 } }, targets: { 'climate.heating': { matched: true } }, match: true }] });
    const done = () => ({ response: { response_type: 'action_done', speech: { plain: { speech: 'Temperature set' } }, data: { success: [{ type: 'entity', id: 'climate.heating' }], failed: [] } } });
    const celsius = assistant({ preview: setTo, process: done });
    assert.deepEqual(await celsius.ask('set the lounge to 21'), { say: 'Temperature set' });
    assert.equal(celsius.intents[0].proposal.value, 21);
    for (const unit of ['°F', 'K', null]) {
        const a = assistant({ preview: setTo, process: done, unit });
        assert.equal(await a.ask('set the lounge to 21'), null, String(unit));
        assert.equal(a.sent.processed.length, 0, String(unit)); assert.equal(a.intents.length, 0, String(unit));
        assert.ok(a.logs.some(l => l.code === 'fallback' && l.outcome === 'temperature-unit'));
    }
});

test('a prohibition, also behind a misheard lead, never reaches the Home Assistant preview or process call', async () => {
    const { wakeReading } = require('../../lib/home-command');
    const { stripWoken } = require('../../lib/voice-service');
    // As the voice turn would hand them over: the command after the wake strip, with the words as heard.
    for (const heard of ["Hey north, don't turn the lights off", "Nodie, don't turn the lounge lights off", 'Hey Nadia, never turn the lounge lights off', 'Hey north, don’t turn the lights off']) {
        const reading = wakeReading(stripWoken(heard), heard);
        const a = assistant();
        assert.equal(await a.ask(reading.text, { how: 'wake', wakeScore: 0.95, room: 'Living Room', nameLed: reading.nameLed, heard }), null, heard);
        assert.equal(a.sent.previews.length, 0, `${heard}: never previewed`);
        assert.equal(a.sent.processed.length, 0, `${heard}: never processed`);
        assert.ok(a.logs.some(l => l.code === 'fallback' && l.outcome === 'prohibited'), heard);
    }
    // Nor as the words alone on a push-to-talk turn, nor as a reading offered by the caller.
    for (const text of ["don't turn the lounge lights off", 'never switch the lamp on']) {
        const b = assistant();
        assert.equal(await b.ask(text), null, text); assert.equal(b.sent.previews.length, 0, text);
    }
});

test('time and date questions, curly apostrophes too, never reach the Home Assistant preview', async () => {
    for (const text of ['What’s the time?', 'what date is it', 'tell me the time', "what's the date", 'What’s the weather like?', 'what day is it']) {
        const a = assistant();
        assert.equal(await a.ask(text), null, text);
        assert.equal(a.sent.previews.length, 0, text);
    }
});

test('"that’s right" with a curly apostrophe confirms like "that\'s right"', async () => {
    for (const yes of ['that’s right', "that's right"]) {
        const a = assistant();
        assert.match((await a.ask('open the blind', { how: 'named' })).say, /are you sure/);
        const pending = a.skill.takePending();
        const out = await a.ask(yes, { how: 'named', pending });
        assert.doesNotMatch(out?.say || '', /are you sure/, yes);
        assert.equal(a.sent.processed.length, 1, `${yes}: the confirmed change is sent`);
    }
});

test('a negation anywhere in the words or a reading of them goes to the model: never previewed, never processed', async () => {
    const { addressRest } = require('../../modules/name-variants');
    const inputs = ["Hey Nodie, don't turn the lounge lights off, leave them on", "Hey Nodie, don't turn the lounge lights off, can you?", "Hey Nodie, don't open the blind, will you", "Hey Nodie, don't turn the lounge lights off then go to bed", "Hey Nodie, don't you dare turn the lounge lights off", "Hey Nodie, the lights in the lounge, don't turn them off", 'Hey Nodie, whatever you do tonight please don’t turn the lounge lights off', "don't, turn the lounge lights off", "Don't. Turn the lounge lights off.", 'Never, Nodie, turn the lounge lights off', "Please don't, Nodie, turn the lounge lights off", "you mustn't turn the lounge lights off", 'don`t turn the lounge lights off', 'don´t turn the lounge lights off', 'dont turn the lounge lights off', 'do not turn the lounge lights off', "you won't turn the lounge lights off", 'no need to turn the lounge lights off', 'you must not open the blind'];
    for (const heard of inputs) {
        // As LocalVoice hands it over (her name removed) and as heard: neither is ever previewed.
        for (const text of [addressRest(heard) || heard, heard]) {
            const a = assistant();
            assert.equal(await a.ask(text, { how: 'named' }), null, text);
            assert.equal(a.sent.previews.length, 0, `${text}: never previewed`);
            assert.equal(a.sent.processed.length, 0, `${text}: never processed`);
        }
    }
    // A negation in the words as heard stops the turn too.
    const lead = assistant();
    assert.equal(await lead.ask('turn off the lights in the lounge', { how: 'wake', wakeScore: 0.95, heard: "Hey Nodie, don't, turn the lights off" }), null);
    assert.equal(lead.sent.previews.length, 0);
    // Valid commands are unchanged.
    const ok = assistant();
    assert.deepEqual(await ok.ask('turn off the lights in the lounge'), { say: 'Turned off the lights' });
});

test('more time, date and weather phrasings never reach the preview; "for the time being" goes to the model too', async () => {
    for (const text of ["what's the current time", 'what is the current time', 'tell me the current time', 'current time', 'time please', "what's the current date", 'what is today', 'what year is it', 'what month is it', 'how hot is it outside', 'will it be cloudy', 'is there a storm coming', 'turn the lights off for the time being']) {
        const a = assistant();
        assert.equal(await a.ask(text), null, text);
        assert.equal(a.sent.previews.length, 0, `${text}: never previewed`);
    }
});

// As LocalVoice hands a turn over: on a wake turn the command after the wake strip, its readings and the words as heard.
async function neverActs(heard, how) {
    const { wakeReading } = require('../../lib/home-command');
    const { stripWoken } = require('../../lib/voice-service');
    const { addressRest } = require('../../modules/name-variants');
    const reading = how === 'wake' ? wakeReading(stripWoken(heard), heard) : { text: addressRest(heard) || heard, nameLed: false };
    const a = assistant();
    const out = await a.ask(reading.text, { how, wakeScore: 0.95, room: 'Living Room', nameLed: reading.nameLed, heard: how === 'wake' ? heard : reading.text });
    assert.equal(out, null, `${how}: ${JSON.stringify(heard)}`);
    assert.equal(a.sent.previews.length, 0, `${how}: ${JSON.stringify(heard)} never previewed`);
    assert.equal(a.sent.processed.length, 0, `${how}: ${JSON.stringify(heard)} never processed`);
}

test('a negation counts with any apostrophe glyph, a space, a hyphen or none in its place', async () => {
    for (const glyph of ['′', '‛', '＇', 'ʹ', ' ', '-']) {
        await neverActs(`don${glyph}t turn the lounge lights off`, 'named');
        await neverActs(`Hey Nodie, don${glyph}t turn the lounge lights off`, 'wake');
    }
    for (const text of ["do n't turn the lounge lights off", 'mustn′t open the blind', 'won t open the blind']) { await neverActs(text, 'named'); await neverActs(`Hey Nodie, ${text}`, 'wake'); }
    for (const heard of ['Hey mustn′t, turn off the lights in the lounge', 'Hey mustn t, turn off the lights in the lounge', 'Hey don t, turn off the lights in the lounge', 'Hey won t, turn off the lights in the lounge']) await neverActs(heard, 'wake');
});

test('a negation split by punctuation, extra spaces, a line break or a non-breaking space still counts', async () => {
    for (const text of ['Do. Not. Open the blind.', 'Nodie, do, not turn the lounge lights off', 'do - not open the blind', 'do... not open the blind', 'no need, to open the blind', 'you must, not open the blind', 'do  not turn the lounge lights off', 'do\nnot turn the lounge lights off', 'do not open the blind', 'no need to open the blind', 'you must not open the blind']) await neverActs(text, 'named');
    await neverActs('Hey Nodie. Do. Not. Turn the lounge lights off.', 'wake');
});

test('the wider negation family never acts, on named and wake turns', async () => {
    for (const phrase of ['you should not turn the lounge lights off', "you shouldn't turn the lounge lights off", "you can't turn the lounge lights off", 'you cannot turn the lounge lights off', "you needn't turn the lounge lights off", 'you need not turn the lounge lights off', "let's not turn the lounge lights off", "you didn't turn the lounge lights off", "you're not to turn the lounge lights off", 'please not turn the lounge lights off', 'under no circumstances turn the lounge lights off', 'avoid turning the lounge lights off', 'stop turning the lounge lights off', "you shan't open the blind", 'nobody turn the lounge lights off', 'no need to open the blind']) {
        await neverActs(phrase, 'named');
        await neverActs(`Hey Nodie, ${phrase}`, 'wake');
    }
});

test('a negated wake lead is never dropped into a command', async () => {
    for (const lead of ["needn't", "shan't", 'never', "don't", 'not now', 'nobody', 'no need', 'mustn′t']) {
        const heard = `Hey ${lead}, turn off the lights in the lounge`;
        await neverActs(heard, 'wake');
    }
    // Bare "no" and "stop" stay out of the check: a valid command still acts.
    const ok = assistant();
    assert.deepEqual(await ok.ask('stop the blind'), null);
    assert.equal(ok.sent.previews.length, 1, '"stop the blind" is previewed like any command');
    const lights = assistant();
    assert.deepEqual(await lights.ask('turn off the lights in the lounge', { how: 'wake', wakeScore: 0.95, heard: 'Hey, no dear, turn off the lights in the lounge' }), { say: 'Turned off the lights' });
});

test('the hour, the day, outside and the day ahead never reach the preview', async () => {
    for (const text of ["what's the hour", 'what’s the hour', 'is it Monday', 'is it wet outside', "what's the temperature outside", "how's the day looking"]) {
        const a = assistant();
        assert.equal(await a.ask(text), null, text);
        assert.equal(a.sent.previews.length, 0, `${text}: never previewed`);
    }
});

test('a wake lead that is a negation, a refusal or a "no thanks" never acts and is never previewed', async () => {
    const { negated } = require('../../lib/home-command');
    const words = ['isn′t', 'isn t', "isn't", 'isnt', 'aren′t', "aren't", 'arent', 'wasn′t', 'wasnt', "weren't", "hasn't", 'hasnt', "haven't", "hadn't", "ain't", 'aint', "oughtn't", "mightn't", "daren't", 'darent', 'no more', 'no thanks', 'thank you', 'no longer', 'no no', 'nothing', 'none', 'neither', 'nor', 'nevermind', 'never mind', 'nope', 'nah', 'nowt'];
    for (const word of words) for (const rest of ['turn off the lights in the lounge', 'open the blind']) await neverActs(`Hey ${word}, ${rest}`, 'wake');
    // The whole-sentence check stays narrow: "thank you" or "nothing" after a command is not a negation.
    assert.equal(negated('turn off the lights in the lounge, thank you'), false);
    // Her misheard name and a bare "no" still act.
    const lights = assistant();
    assert.deepEqual(await lights.ask('turn off the lights in the lounge', { how: 'wake', wakeScore: 0.95, heard: 'Hey, no dear, turn off the lights in the lounge' }), { say: 'Turned off the lights' });
    const correction = assistant();
    await correction.ask('no, turn off the lights in the lounge', { how: 'named', heard: 'no, turn off the lights in the lounge' });
    assert.ok(correction.sent.previews.length > 0 && !correction.logs.some(l => l.outcome === 'prohibited'), 'a bare "no" is not a negation');
    const front = assistant();
    await front.ask('front, turn off the lights in the lounge', { how: 'wake', wakeScore: 0.95, heard: 'Hey front, turn off the lights in the lounge' });
    assert.equal(front.sent.previews.length, 0, 'an unknown lead is never previewed');
    assert.ok(front.logs.some(l => l.outcome === 'unknown-lead'), 'refused as an unknown lead, not as a negation');
});

test('more time and weather phrasings, extra spaces too, never reach the preview', async () => {
    for (const text of ['what hour is it', 'is today Monday', 'is it cold out', 'how is today looking', "what's the temp outside", 'how hot is it outdoors', 'is it drizzling', 'is it icy', 'will it be wet tomorrow', "what's it like outside", 'what is the  time', 'what  is\tthe time']) {
        const a = assistant();
        assert.equal(await a.ask(text), null, text);
        assert.equal(a.sent.previews.length, 0, `${text}: never previewed`);
    }
});

test('"stop" before a noun is a command, not a negation', async () => {
    const { negated } = require('../../lib/home-command');
    for (const text of ['stop living room blind', 'stop ceiling fan', 'stop the blind']) assert.equal(negated(text), false, text);
    for (const text of ['stop turning the lights off', 'stop opening the blind', 'stop switching the lamp on']) assert.equal(negated(text), true, text);
    const a = assistant();
    await a.ask('stop living room blind');
    assert.equal(a.sent.previews.length, 1, 'previewed like any command');
});

test('a negated lock request hears the lock refusal, on named and wake turns; nothing is previewed', async () => {
    for (const text of ["can't you unlock the front door", 'why not unlock the front door', "don't lock the back door"]) {
        for (const [how, heard] of [['named', text], ['wake', `Hey Nodie, ${text}`]]) {
            const a = assistant();
            const out = await a.ask(text, { how, wakeScore: 0.95, heard });
            assert.equal(out?.say, "I don't control locks by voice. Nothing was changed.", `${how}: ${text}`);
            assert.equal(a.sent.previews.length, 0); assert.equal(a.sent.processed.length, 0);
        }
    }
    // A question about a lock is not a lock request.
    const q = assistant();
    assert.equal(await q.ask("isn't the front door locked"), null);
});

test('a wake lead that is not her name goes to the model: never previewed, never processed', async () => {
    for (const lead of ['mum', 'oh', 'well', 'naw', 'nay', 'nowhere', 'noone', 'nought', 'nix', 'negative', 'cancel', 'wait', 'nuh-uh']) {
        for (const rest of ['turn off the lights in the lounge', 'open the blind']) await neverActs(`Hey ${lead}, ${rest}`, 'wake');
    }
    for (const heard of ['Hey oh nothing, turn off the lights in the lounge', 'Hey okay no thanks, turn off the lights in the lounge']) await neverActs(heard, 'wake');
    // Her misheard name still acts, through the same path LocalVoice takes.
    const { wakeReading } = require('../../lib/home-command');
    const { stripWoken } = require('../../lib/voice-service');
    const heard = 'Hey, no dear, turn off the lights in the lounge';
    const reading = wakeReading(stripWoken(heard), heard);
    const a = assistant();
    assert.deepEqual(await a.ask(reading.text, { how: 'wake', wakeScore: 0.95, room: 'Living Room', nameLed: reading.nameLed, heard }), { say: 'Turned off the lights' });
});

test('the lock refusal is only for locking a door, gate or lock; other "lock" words go to the model', async () => {
    for (const text of ["can't you unlock the front door", 'why not lock the back door', "don't unlock the garden gate"]) {
        const a = assistant();
        assert.equal((await a.ask(text, { how: 'named', heard: text }))?.say, "I don't control locks by voice. Nothing was changed.", text);
    }
    for (const text of ["don't lock the screen", "don't play the lock picking lawyer", "why doesn't the lock work"]) {
        const a = assistant();
        assert.equal(await a.ask(text, { how: 'named', heard: text }), null, text);
        assert.equal(a.sent.previews.length, 0, text);
    }
});

test('"stop" before an -ing word stays a negation, except a room word', () => {
    const { negated } = require('../../lib/home-command');
    for (const text of ['stop blinking the lights', 'stop flashing the lamp', 'stop turning the lights off']) assert.equal(negated(text), true, text);
    for (const text of ['stop ceiling fan', 'stop living room blind', 'stop dining room blind', 'stop landing light', 'stop sitting room blind', 'stop drawing room blind']) assert.equal(negated(text), false, text);
});

test('still more time and weather phrasings never reach the preview', async () => {
    for (const text of ["what's the year", "what's the month", 'which day of the week is it', 'tell me the hour', 'is tomorrow Friday', 'is it hot today', 'is it freezing', 'is it pouring', "what's it like out", 'will it be dry tomorrow', 'how many degrees is it outside']) {
        const a = assistant();
        assert.equal(await a.ask(text), null, text);
        assert.equal(a.sent.previews.length, 0, `${text}: never previewed`);
    }
    // A room's temperature is still Home Assistant's question.
    const room = assistant();
    await room.ask('is it hot in the lounge');
    assert.equal(room.sent.previews.length, 1);
});

test('a short wake sentence ending in a full stop is not a lead: it acts, and "Yes." confirms', async () => {
    const { wakeRefusal } = require('../../lib/home-command');
    for (const heard of ['Lights off.', 'Hey, lights off.', 'Open the blind.', 'Yes.', 'Hey, yes.', 'Yes please.', 'Hey Nodie, yes']) assert.equal(wakeRefusal(heard.replace(/^Hey,?\s*(?:Nodie,\s*)?/, ''), heard), null, heard);
    const lights = assistant();
    assert.deepEqual(await lights.ask('turn off the lights in the lounge', { how: 'wake', wakeScore: 0.95, heard: 'Hey, turn off the lights in the lounge.' }), { say: 'Turned off the lights' });
    for (const [text, heard] of [['Yes.', 'Yes.'], ['yes.', 'Hey, yes.'], ['Yes please.', 'Yes please.'], ['yes', 'Hey Nodie, yes']]) {
        const a = assistant();
        assert.match((await a.ask('open the blind', { how: 'named' })).say, /are you sure/);
        const pending = a.skill.takePending();
        const out = await a.ask(text, { how: 'wake', wakeScore: 0.95, heard, pending });
        assert.doesNotMatch(out?.say || '', /are you sure|wasn't sure/, heard);
        assert.equal(a.sent.processed.length, 1, `${heard}: the confirmed change is sent`);
    }
});

test('the three-word negation window starts after her name, not inside it', async () => {
    const { wakeRefusal } = require('../../lib/home-command');
    for (const heard of ['Hey no dear, no thanks, lights off', 'Hey Nodie, oh no thanks, turn off the lights in the lounge']) {
        assert.equal(wakeRefusal('lights off', heard), 'negated-lead', heard);
        await neverActs(heard, 'wake');
    }
});

test('a wake yes split by punctuation confirms like "Yes please.", and an unsure wake still changes nothing', async () => {
    for (const heard of ['Yes, please.', 'Yes, yes.', 'Yes. Yes.', 'Yes, please']) {
        for (const score of [0.95, 0.5]) {
            const a = assistant();
            assert.match((await a.ask('open the blind', { how: 'named' })).say, /are you sure/);
            const pending = a.skill.takePending();
            const out = await a.ask(heard, { how: 'wake', wakeScore: score, heard, pending });
            if (score >= 0.8) {
                assert.doesNotMatch(out?.say || '', /are you sure|wasn't sure/, heard);
                assert.equal(a.sent.processed.length, 1, `${heard}: the waiting change is sent once`);
                assert.equal(a.sent.processed[0].text, 'open the blind');
            } else {
                assert.match(out?.say || '', /wasn't sure that yes was for me/, `${heard} at ${score}`);
                assert.equal(a.sent.processed.length, 0, `${heard} at ${score}: nothing changes`);
            }
        }
    }
});

test('a trailing "thanks" or "thank you" is a courtesy: the command reaches the Home Assistant preview, not refused', async () => {
    for (const heard of ['Hey Nodie, turn off the lights in the lounge thanks', 'Hey Nodie, turn off the lights in the lounge, thank you']) {
        const a = assistant();
        const text = heard.replace(/^Hey Nodie, /, '');
        await a.ask(text, { how: 'wake', wakeScore: 0.95, nameLed: true, heard });
        // Reaches Home Assistant's own matcher as the words were said (whether Assist matches the courtesy word is its call).
        assert.deepEqual(a.sent.previews.map(p => p.sentences[0]), [text], heard);
        assert.ok(!a.logs.some(l => ['prohibited', 'unknown-lead'].includes(l.outcome)), `${heard}: not refused`);
    }
    const { wakeRefusal } = require('../../lib/home-command');
    assert.equal(wakeRefusal('lights off thanks', 'Hey Nodie, lights off thanks'), null);
    assert.equal(wakeRefusal('lights off, thank you', 'Hey Nodie, lights off, thank you'), null);
});

test('a bare "No." goes to the model without a preview, like "No, lights off."', async () => {
    for (const heard of ['No.', 'Hey, no.', 'No, lights off.']) {
        const a = assistant();
        const text = heard.replace(/^Hey, /, '');
        assert.equal(await a.ask(text, { how: 'wake', wakeScore: 0.95, heard }), null, heard);
        assert.equal(a.sent.previews.length, 0, `${heard}: never previewed`);
        assert.ok(a.logs.some(l => l.code === 'fallback' && l.outcome === (heard === 'No, lights off.' ? 'unknown-lead' : 'bare-no')), heard);
    }
});

test('a leading or standalone thanks is not a courtesy: never previewed, on wake and named turns', async () => {
    for (const heard of ['Hey Nodie, thanks, unlock the front door', 'Hey Nodie, thanks, lights off', 'Hey Nodie, thanks but no thanks', 'Hey Nodie, thank you, no', 'Hey Nodie, thanks']) {
        const text = heard.replace(/^Hey Nodie, /, '');
        for (const [how, said] of [['wake', heard], ['named', `Nodie, ${text}`]]) {
            const a = assistant();
            const out = await a.ask(text, { how, wakeScore: 0.95, nameLed: true, heard: said });
            assert.equal(a.sent.previews.length, 0, `${how}: ${heard} never previewed`);
            assert.equal(a.sent.processed.length, 0, `${how}: ${heard} never processed`);
            if (!/unlock/.test(heard)) assert.equal(out, null, `${how}: ${heard}`);
        }
    }
});

test('a punctuated wake yes outside the 30 s window is an unknown lead: nothing previewed', async () => {
    const a = assistant();
    assert.match((await a.ask('open the blind', { how: 'named' })).say, /are you sure/);
    const pending = a.skill.takePending();
    assert.equal(await a.ask('Yes, please.', { how: 'wake', wakeScore: 0.95, heard: 'Yes, please.', pending: { ...pending, at: Date.now() - 40000 } }), null);
    assert.equal(a.sent.previews.length, 1, 'only the first request was previewed');
    assert.equal(a.sent.processed.length, 0);
    assert.ok(a.logs.some(l => l.code === 'fallback' && l.outcome === 'unknown-lead'));
});

test('a wake with no score (the detector reported none) never blocks a plain command, and never confirms a cover', async () => {
    const lights = assistant();
    assert.deepEqual(await lights.ask('turn off the lights in the lounge', { how: 'wake', wakeScore: null, heard: 'Hey Nodie, turn off the lights in the lounge' }), { say: 'Turned off the lights' });
    // A "yes" with nothing waiting is not a home command either way: no change, and no refusal.
    const idle = assistant();
    assert.equal((await idle.ask('yes', { how: 'wake', wakeScore: null, heard: 'Hey Nodie, yes' }))?.say?.includes("wasn't sure") ?? false, false);
    assert.equal(idle.sent.processed.length, 0);
    // A cover waiting for yes: a sure wake confirms it once; an unsure or unknown one changes nothing.
    for (const score of [0.95, 0.5, null]) {
        const a = assistant();
        assert.match((await a.ask('open the blind', { how: 'named' })).say, /are you sure/);
        const pending = a.skill.takePending();
        const out = await a.ask('yes', { how: 'wake', wakeScore: score, heard: 'Hey Nodie, yes', pending });
        if (score === 0.95) assert.equal(a.sent.processed.length, 1, 'confirmed once');
        else { assert.match(out?.say || '', /wasn't sure that yes was for me/, String(score)); assert.equal(a.sent.processed.length, 0, String(score)); }
    }
    // Opening a cover on a wake, sure or not, still asks first; locks are still refused.
    for (const score of [0.95, null]) {
        const a = assistant();
        const out = await a.ask('open the blind', { how: 'wake', wakeScore: score, heard: 'Hey Nodie, open the blind' });
        assert.equal(a.sent.processed.length, 0, String(score));
        assert.ok((score === 0.95 ? /are you sure/ : /press the button/).test(out?.say || ''), `${score}: ${JSON.stringify(out)}`);
    }
});
