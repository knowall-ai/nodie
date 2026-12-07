/**
 * Fresh context and no wasted thinking for local voice:
 * - only the current session (no quiet gap of LOCAL_HISTORY_GAP_MINUTES) is sent to the model; the store keeps every turn;
 * - her own device-control refusals are left out of the model's context;
 * - a model whose thinking pass keeps running out of budget stops being asked to think.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { sessionTurns, withoutDeviceRefusals, deviceRefusal, modelTurns, SESSION_GAP_MS } = require('../../lib/conversation-history');
const { LocalVoice } = require('../../lib/local-voice');

const MIN = 60000, NOW = Date.parse('2026-12-07T18:00:00Z');
const at = minutesAgo => new Date(NOW - minutesAgo * MIN).toISOString();
const pair = (user, assistant, minutesAgo) => [{ role: 'user', content: user, at: at(minutesAgo) }, { role: 'assistant', content: assistant, at: at(minutesAgo) }];

test('sessionTurns keeps the turns after the last quiet gap; turns with no time never end the session', () => {
    const turns = [...pair('Old question', 'Old answer', 180), ...pair('Earlier', 'Earlier answer', 20), ...pair('Recent', 'Recent answer', 8), ...pair('Latest', 'Latest answer', 1)];
    assert.equal(SESSION_GAP_MS, 10 * MIN);
    assert.deepEqual(sessionTurns(turns, NOW).map(t => t.content), ['Recent', 'Recent answer', 'Latest', 'Latest answer'], 'a 12-minute gap ends the earlier session');
    assert.deepEqual(sessionTurns(pair('Old', 'Old answer', 30), NOW), [], 'a quiet gap before now leaves no context');
    assert.deepEqual(sessionTurns(turns, NOW, 0), turns, 'a gap of 0 keeps every turn');
    const untimed = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }];
    assert.deepEqual(sessionTurns(untimed, NOW), untimed, 'caller-supplied context without times is kept');
    assert.deepEqual(sessionTurns([], NOW), []);
});

test('device-control refusals and the request they answered are left out of the model messages', () => {
    for (const reply of ["I can't control the lights yet. Try saying 'Nodie, turn the lights on'.", "I don't have that tool right now.", 'You need to address me by name, so I can’t control the lights yet.', 'Home Assistant is not connected, so I cannot switch the lamp.'])
        assert.equal(deviceRefusal(reply), true, reply);
    for (const reply of ['The lounge lights are off.', "I can't find that film.", 'It is six o’clock.', 'Which light do you mean?'])
        assert.equal(deviceRefusal(reply), false, reply);
    const messages = modelTurns([...pair('Turn the lounge lights off', "I can't control the lights yet.", 3), ...pair('What time is it?', 'It is six o’clock.', 2)]);
    assert.deepEqual(withoutDeviceRefusals(messages), [{ role: 'user', content: 'What time is it?' }, { role: 'assistant', content: 'It is six o’clock.' }]);
});

const wav = () => { const b = Buffer.alloc(44); b.write('RIFF'); return b; };
const haTool = { type: 'function', function: { name: 'control_home_device', description: 'Change a home device.', parameters: { type: 'object', properties: {} } } };
const say = reply => Response.json({ message: { tool_calls: [{ function: { name: 'respond_to_user', arguments: { reply } } }] } });

function localVoice({ chat, values = {}, historyStore, thinkBudgetMs }) {
    const requests = [], logs = [];
    const config = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'qwen3.5:9b', THINK_MODE: 'auto', ...values };
    const logger = { write: (level, event, fields = {}) => logs.push({ level, event, ...fields }) };
    const voice = new LocalVoice({ config: (k, d) => config[k] ?? d, logger, historyStore,
        homeAssistant: { tools: () => [haTool], handles: name => name === 'control_home_device', call: async () => JSON.stringify({ status: 'confirmed' }) },
        fetchImpl: async (url, options) => {
            if (url.includes('/api/chat')) { const body = JSON.parse(options.body); requests.push(body); return chat(body, requests.length, options); }
            return new Response(wav());
        } });
    if (thinkBudgetMs) voice.thinkBudgetMs = thinkBudgetMs;
    return { voice, requests, logs, thinks: () => logs.filter(l => l.event === 'voice.think'), stages: () => logs.filter(l => l.event === 'voice.stage').map(l => l.stage) };
}
const store = turns => ({ load: async () => ({ epoch: 'e', turns: turns.map(t => ({ ...t })) }), append: async (_epoch, user, assistant) => ({ epoch: 'e', turns: [...turns, { role: 'user', content: user }, { role: 'assistant', content: assistant }] }) });
const sent = body => body.messages.filter(m => m.role !== 'system').map(m => m.content).join('\n');

test('local voice sends only the current session, without her earlier device refusals; the store is untouched', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const turns = [...pair('Nodie, turn on the lounge lights', 'You need to address me by name, so I can\'t control the lights yet.', 240), ...pair('Nodie, what is the capital of France?', 'Paris.', 200),
        ...pair('Nodie, turn the lounge lights off', "I can't control the lights yet. Try saying 'Nodie, turn them off'.", 4), ...pair('Nodie, what is the capital of Spain?', 'Madrid.', 3)];
    const v = localVoice({ historyStore: store(turns), values: { THINK_MODE: 'never' }, chat: () => say('It is six o’clock.') });
    await v.voice.converse(null, { text: 'Nodie, what time is it?', speak: false });
    const context = sent(v.requests[0]);
    assert.match(context, /capital of Spain/, 'a recent turn is sent'); assert.match(context, /Madrid/);
    assert.doesNotMatch(context, /France|Paris/, 'a turn before the quiet gap is not sent');
    assert.doesNotMatch(context, /control the lights|address me by name/, 'her refusals are not sent');
    assert.doesNotMatch(context, /turn the lounge lights off|turn on the lounge lights/, 'nor the requests they answered');
    assert.equal(turns.length, 8, 'the saved turns are not changed');

    const all = localVoice({ historyStore: store(turns), values: { THINK_MODE: 'never', LOCAL_HISTORY_GAP_MINUTES: '0' }, chat: () => say('OK.') });
    await all.voice.converse(null, { text: 'Nodie, what time is it?', speak: false });
    assert.match(sent(all.requests[0]), /Paris/, 'LOCAL_HISTORY_GAP_MINUTES=0 sends older turns too');
});

test('thinking that keeps running out of budget is skipped: no thinking pass for "turn the lounge lights off" or "what time is it"', async () => {
    const v = localVoice({ thinkBudgetMs: 30, chat: (body, _n, options) => body.think
        ? new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
        : say('Done.') });
    const push = (text, history = []) => v.voice.converse(null, { text, pushToTalk: true, persist: false, speak: false, controls: false, history });
    // Two home-device asks plan to think first, and both passes run out of budget.
    await push('turn the lounge lights on for me'); await push('turn the kitchen lights on for me');
    assert.deepEqual(v.requests.map(r => r.think), [true, false, true, false]);
    assert.deepEqual(v.thinks().map(l => [l.thought, l.thinkCode]), [['none', 'budget'], ['none', 'budget']]);
    assert.equal(v.logs.filter(l => l.event === 'voice.think-skip').length, 1, 'the skip is logged once');

    // From then on the same asks answer fast, with no model-think stage.
    v.requests.length = 0; v.logs.length = 0;
    await push('turn the lounge lights off for me');
    // "what time is it" right after her question about the lights reads as an answer to it, so it planned a home-device think.
    await push('what time is it', [{ role: 'user', content: 'turn the lounge lights on for me' }, { role: 'assistant', content: 'Which lights do you mean?' }]);
    assert.deepEqual(v.requests.map(r => r.think), [false, false]);
    assert.ok(!v.stages().includes('model-think'));
    assert.deepEqual(v.thinks().map(l => [l.thought, l.thinkCode]), [['none', 'budget'], ['none', 'budget']]);
});

test('a skipped model is probed again now and then; an answer within budget, or another model, thinks again', async () => {
    let slow = true;
    const v = localVoice({ thinkBudgetMs: 30, chat: (body, _n, options) => body.think && slow
        ? new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
        : say('Done.') });
    const push = text => v.voice.converse(null, { text, pushToTalk: true, persist: false, speak: false, controls: false, history: [] });
    await push('turn the lounge lights on for me'); await push('turn the lounge lights off for me');
    v.requests.length = 0; slow = false;
    for (let i = 0; i < 20; i++) await push('turn the lounge lights on for me');
    assert.equal(v.requests.filter(r => r.think).length, 1, 'one probe in twenty');
    v.requests.length = 0;
    await push('turn the lounge lights on for me');
    assert.equal(v.requests[0].think, true, 'the probe answered within budget, so thinking is back');

    const other = localVoice({ thinkBudgetMs: 30, values: {}, chat: (body, _n, options) => body.think
        ? new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
        : say('Done.') });
    const ask = text => other.voice.converse(null, { text, pushToTalk: true, persist: false, speak: false, controls: false, history: [] });
    await ask('turn the lounge lights on for me'); await ask('turn the lounge lights off for me');
    other.voice.config = (k, d) => ({ LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'qwen3:8b', THINK_MODE: 'auto' })[k] ?? d;
    other.requests.length = 0;
    await ask('turn the lounge lights on for me');
    assert.equal(other.requests[0].think, true, 'another model is not skipped');
});

test('the budget skip is for Automatic only: Always still thinks, and a mode change starts the count again', async () => {
    const values = { THINK_MODE: 'always' };
    const v = localVoice({ thinkBudgetMs: 30, values, chat: (body, _n, options) => body.think
        ? new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
        : say('Done.') });
    const config = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'qwen3.5:9b' };
    v.voice.config = (k, d) => ({ ...config, ...values })[k] ?? d;
    const push = text => v.voice.converse(null, { text, pushToTalk: true, persist: false, speak: false, controls: false, history: [] });
    for (let i = 0; i < 3; i++) await push('turn the lounge lights on for me');
    assert.deepEqual(v.requests.filter(r => r.think).length, 3, 'Always thinks on every reply, however often it runs out of budget');
    assert.equal(v.logs.filter(l => l.event === 'voice.think-skip').length, 0);

    // Automatic: two misses arm the skip.
    values.THINK_MODE = 'auto'; v.requests.length = 0;
    await push('turn the lounge lights on for me'); await push('turn the lounge lights off for me'); await push('turn the lounge lights on for me');
    assert.deepEqual(v.requests.map(r => r.think), [true, false, true, false, false], 'misses under Always do not count for Automatic');

    // Switching to Always and back starts again: Always thinks, and Automatic needs two new misses.
    values.THINK_MODE = 'always'; v.requests.length = 0;
    await push('turn the lounge lights on for me');
    values.THINK_MODE = 'auto';
    await push('turn the lounge lights on for me');
    assert.deepEqual(v.requests.map(r => r.think), [true, false, true, false]);
});

test('a turn under Never, or with another model, also starts the Automatic miss count again', async () => {
    const values = { THINK_MODE: 'auto', LOCAL_LLM_MODEL: 'qwen3.5:9b' };
    const v = localVoice({ thinkBudgetMs: 30, chat: (body, _n, options) => body.think
        ? new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
        : say('Done.') });
    v.voice.config = (k, d) => ({ LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', ...values })[k] ?? d;
    const push = text => v.voice.converse(null, { text, pushToTalk: true, persist: false, speak: false, controls: false, history: [] });
    const armed = async () => { await push('turn the lounge lights on for me'); await push('turn the lounge lights off for me'); };
    for (const change of [() => { values.THINK_MODE = 'never'; }, () => { values.LOCAL_LLM_MODEL = 'llama3.2:3b'; }]) {
        await armed();
        change(); await push('turn the lounge lights on for me');
        values.THINK_MODE = 'auto'; values.LOCAL_LLM_MODEL = 'qwen3.5:9b'; v.requests.length = 0;
        await push('turn the lounge lights on for me');
        assert.equal(v.requests[0].think, true, 'Automatic starts fresh');
    }
});
