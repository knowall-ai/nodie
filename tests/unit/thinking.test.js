const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const thinking = require('../../lib/thinking');
const { LocalVoice } = require('../../lib/local-voice');
const { Logger } = require('../../lib/logger');
const { normalize, validate, validateSettingsPatch } = require('../../lib/config-schema');

const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, '../fixtures/thinking-cases.json'), 'utf8'));

test('plan: the shared decision table (Never / Automatic / Always)', () => {
    for (const { in: input, when, code } of cases.plan) assert.deepEqual(thinking.plan(input), { when, code }, JSON.stringify(input));
});

test('needsRetry: a skill turn whose fast first sentence states or promises an answer without the tool', () => {
    for (const c of cases.retry) assert.equal(thinking.needsRetry(c.plan, { reply: c.reply, toolCalled: c.toolCalled }), c.retry, JSON.stringify(c));
    for (const c of cases.verdict) assert.equal(thinking.firstSentenceVerdict(c.text, c.final), c.verdict, JSON.stringify(c));
});

test('requests, prohibitions and short answers to her own question', () => {
    const { isRequest } = require('../../lib/audio-gate');
    for (const c of cases.request) assert.equal(isRequest(c.text), c.request, c.text);
    for (const c of cases.answers) assert.equal(thinking.answersQuestion(c.text, c.previous), c.answers, JSON.stringify(c));
    assert.equal(thinking.aimedAt('the kitchen one', 'not-addressed', 'Which light do you mean?'), true);
    assert.equal(thinking.HOME_TOPIC.test('can you make it warmer'), true);
});

test('stripThinking removes every form of hidden reasoning and keeps ordinary text', () => {
    for (const c of cases.strip) assert.equal(thinking.stripThinking(c.in), c.out, c.in);
});

test('the copied patterns stay identical to their sources and to the Python twin', () => {
    const py = JSON.parse(execFileSync(PYTHON, ['-I', '-c', [
        'import importlib.util, json, sys',
        `spec = importlib.util.spec_from_file_location("t", ${JSON.stringify(path.resolve(__dirname, '../../unmute-service/thinking.py'))})`,
        'm = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
        'print(json.dumps({k: getattr(m, k) for k in ["HOME_TOPIC", "WEATHER_TOPIC", "MEDIA_TOPIC", "MEMORY_TOPIC", "REASONING", "PROHIBITION", "NOT_PROHIBITION", "CLAUSE", "PROMISE", "REFUSAL", "ACK", "TAG_QUESTION", "BUT", "DOWNLOAD_TOPIC", "MODES", "THOUGHTS", "CODES", "THINK_BUDGET_SEC"]}))'
    ].join('\n')], { encoding: 'utf8' }));
    assert.equal(py.WEATHER_TOPIC, require('../../lib/weather').WEATHER_TOPIC.source);
    assert.equal(py.MEDIA_TOPIC, require('../../lib/jellyfin').MEDIA_TOPIC.source);
    assert.equal(py.DOWNLOAD_TOPIC, require('../../lib/downloads').DOWNLOAD_TOPIC.source);
    for (const key of ['HOME_TOPIC', 'MEMORY_TOPIC', 'REASONING', 'PROHIBITION', 'NOT_PROHIBITION', 'CLAUSE', 'PROMISE', 'REFUSAL', 'ACK', 'TAG_QUESTION', 'BUT']) assert.equal(py[key], thinking[key].source, key);
    assert.deepEqual(py.MODES, thinking.MODES); assert.deepEqual(py.THOUGHTS, thinking.THOUGHTS); assert.deepEqual(py.CODES, thinking.CODES);
    assert.equal(py.THINK_BUDGET_SEC * 1000, thinking.THINK_BUDGET_MS);
    // The memory save words are the Reverie bridge's own.
    const bridge = fs.readFileSync(path.join(__dirname, '../../unmute-service/reverie-bridge.cjs'), 'utf8');
    const save = bridge.match(/const REMEMBER_WORDS = \/(.+)\/i;/)[1];
    assert.ok(thinking.MEMORY_TOPIC.source.startsWith(save), 'MEMORY_TOPIC starts with REMEMBER_WORDS');
    // "Let me check" is the tool benchmark's hedge pattern.
    const bench = path.join(__dirname, '../../tools/toolbench/toolbench.py');
    if (fs.existsSync(bench)) {
        const source = JSON.parse(execFileSync(PYTHON, ['-I', '-c', `import ast,json\nt=ast.parse(open(${JSON.stringify(bench)}, encoding='utf-8').read())\nprint(json.dumps({n.targets[0].id: ast.literal_eval(n.value.args[0]) for n in t.body if isinstance(n,ast.Assign) and getattr(n.targets[0],'id','') == 'PROMISE'}))`], { encoding: 'utf8' }));
        assert.equal(source.PROMISE, thinking.PROMISE.source);
    }
});

test('only Qwen3-family models get a thinking switch; modes normalise to Automatic', () => {
    for (const model of ['qwen3.5:9b', 'nodie-qwen3.5:9b', 'qwen3:8b', 'QWEN3.5']) assert.equal(thinking.supportsThinking(model), true, model);
    for (const model of ['qwen2.5:7b', 'qwen3-coder:30b', 'gemma4:e4b', 'test-model', '', null]) assert.equal(thinking.supportsThinking(model), false, String(model));
    assert.equal(thinking.normalizeMode('always'), 'always'); assert.equal(thinking.normalizeMode(undefined), 'auto'); assert.equal(thinking.normalizeMode('sometimes'), 'auto');
    assert.deepEqual([500, 1500, 4000, 9000, -1, NaN].map(thinking.latencyBucket), ['lt1s', '1-3s', '3-6s', '6s-plus', undefined, undefined]);
});

test('setting plumbing: THINK_MODE defaults to Automatic, is validated, saved and sent to the Unmute session', () => {
    assert.equal(normalize({}).THINK_MODE, 'auto');
    assert.equal(normalize({ thinkMode: 'never' }).THINK_MODE, 'never');
    assert.equal(normalize({ THINK_MODE: '<think>' }).THINK_MODE, 'auto');
    assert.deepEqual(validateSettingsPatch({ THINK_MODE: 'always' }), { THINK_MODE: 'always' });
    assert.throws(() => validateSettingsPatch({ THINK_MODE: 'sometimes' }), /Invalid thinking setting/);
    assert.equal(validate({ VOICE_MODE: 'local', THINK_MODE: 'never' }).THINK_MODE, 'never');
    const html = fs.readFileSync('settings.html', 'utf8');
    assert.match(html, /<select id="thinkMode"[^>]*>\s*<option value="never">Never[^<]*<\/option>\s*<option value="auto">Automatic[^<]*<\/option>\s*<option value="always">Always[^<]*<\/option>/);
    assert.match(fs.readFileSync('settings.js', 'utf8'), /THINK_MODE: el\('thinkMode'\)\.value/);
    assert.match(fs.readFileSync('modules/settings-tv.js', 'utf8'), /thinkMode: 'THINK_MODE'/);
    // The renderer's Unmute session carries the choice; an older backend ignores the unknown field.
    const sockets = [];
    class Socket { constructor() { this.readyState = 0; sockets.push(this); } send(data) { this.sent = JSON.parse(data); } close() {} }
    const context = { module: { exports: {} }, WebSocket: Socket, setTimeout: () => 0, clearTimeout: () => {} };
    vm.runInNewContext(fs.readFileSync('modules/websocket-handler.js', 'utf8'), context);
    new context.module.exports({ UNMUTE_BACKEND_URL: 'ws://localhost', SYSTEM_PROMPT: 'P', THINK_MODE: 'never' }).connect();
    sockets[0].readyState = 1; sockets[0].onopen();
    assert.equal(sockets[0].sent.session.nodie_think, 'never');
    // The compose override mounts the module the generated adapter imports.
    assert.match(fs.readFileSync('unmute-service/compose.override.yml', 'utf8'), /thinking\.py:\/app\/unmute\/thinking\.py:ro/);
});

// --- Local voice mode ---------------------------------------------------------------------------
const wav = () => { const b = Buffer.alloc(44); b.write('RIFF'); return b; };
const haTool = { type: 'function', function: { name: 'control_home_device', description: 'Change a home device.', parameters: { type: 'object', properties: {} } } };
const homeAssistant = (calls = []) => ({ tools: () => [haTool], handles: name => name === 'control_home_device', call: async (name, args) => { calls.push(args); return JSON.stringify({ status: 'confirmed' }); } });
const mediaTool = { type: 'function', function: { name: 'find_media', description: 'Search the film library.', parameters: { type: 'object', properties: {} } } };
const jellyfin = { tools: [mediaTool], handles: name => name === 'find_media', call: async () => ({ items: [{ title: 'A Dinosaur Film' }] }) };

function localVoice({ mode = 'auto', model = 'qwen3.5:9b', utterance, chat, extra = {} }) {
    const requests = [], spoken = [], logs = [];
    const values = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: model, THINK_MODE: mode };
    const logger = { write: (level, event, fields = {}) => logs.push({ level, event, ...fields }) };
    const voice = new LocalVoice({ config: (k, d) => values[k] ?? d, logger, homeAssistant: { tools: () => [], handles: () => false }, ...extra, fetchImpl: async (url, options) => {
        if (url.includes('transcriptions')) return Response.json({ text: utterance });
        if (url.includes('/api/chat')) { const body = JSON.parse(options.body); requests.push(body); return chat(body, requests.length, options); }
        spoken.push(JSON.parse(options.body).text); return new Response(wav());
    } });
    return { voice, requests, spoken, logs, think: () => logs.find(l => l.event === 'voice.think') };
}
const say = reply => Response.json({ message: { tool_calls: [{ function: { name: 'respond_to_user', arguments: { reply } } }] } });

test('local Automatic: a home-device request thinks first; the reasoning is never spoken, saved or logged', async () => {
    const calls = [];
    const t = localVoice({ utterance: 'Nodie, turn off the kitchen lights for me', extra: { homeAssistant: homeAssistant(calls) }, chat: (body, n) => {
        if (n === 1) {
            assert.equal(body.think, true); assert.equal(body.options.num_predict, thinking.THINK_NUM_PREDICT);
            return Response.json({ message: { thinking: 'SECRET reasoning about lights', tool_calls: [{ function: { name: 'control_home_device', arguments: { target: 'kitchen lights', action: 'turn_off' } } }] } });
        }
        assert.equal(body.think, false, 'the answer to a tool result does not think on Automatic');
        return Response.json({ message: { thinking: 'SECRET again', content: '<think>SECRET inline</think>The kitchen lights are off.' } });
    } });
    const result = await t.voice.converse(new Uint8Array(200));
    assert.equal(result.reply, 'The kitchen lights are off.'); assert.deepEqual(t.spoken, ['The kitchen lights are off.']);
    assert.equal(calls.length, 1);
    assert.ok(!JSON.stringify(t.voice.history).includes('SECRET')); assert.ok(!JSON.stringify(t.logs).includes('SECRET'));
    assert.deepEqual({ ...t.think(), level: undefined }, { level: undefined, event: 'voice.think', thought: 'auto', thinkCode: 'skill', bucket: 'lt1s' });
});

test('local Automatic: a skipped skill is retried once with thinking, and the thought answer is used', async () => {
    const t = localVoice({ utterance: 'Nodie, find a film with dinosaurs in it', extra: { jellyfin }, chat: (body, n) => {
        if (n === 1) { assert.equal(body.think, false); return say('We have Jurassic Park.'); }
        if (n === 2) { assert.equal(body.think, true); assert.ok(body.tools.some(tool => tool.function.name === 'find_media')); return Response.json({ message: { tool_calls: [{ function: { name: 'find_media', arguments: { query: 'dinosaurs' } } }] } }); }
        assert.equal(body.think, false); assert.match(body.messages.at(-1).content, /A Dinosaur Film/);
        return Response.json({ message: { content: 'There is A Dinosaur Film.' } });
    } });
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, 'There is A Dinosaur Film.');
    assert.equal(t.requests.length, 3); assert.equal(t.think().thought, 'retry'); assert.equal(t.think().thinkCode, 'skill');
});

test('local Automatic: a fast answer that called the tool is kept, with no retry', async () => {
    const t = localVoice({ utterance: 'Nodie, find a film with dinosaurs in it', extra: { jellyfin }, chat: (body, n) => {
        assert.equal(body.think, false);
        return n === 1 ? Response.json({ message: { tool_calls: [{ function: { name: 'find_media', arguments: {} } }] } }) : Response.json({ message: { content: 'There is A Dinosaur Film.' } });
    } });
    await t.voice.converse(new Uint8Array(200));
    assert.equal(t.requests.length, 2); assert.equal(t.think().thought, 'none');
});

test('local thinking over its budget falls back to the fast answer; a cancelled turn still cancels', async () => {
    const t = localVoice({ utterance: 'Nodie, turn off the kitchen lights for me', extra: { homeAssistant: homeAssistant() }, chat: body => {
        if (body.think) throw new DOMException('The operation timed out.', 'TimeoutError');
        return say('Which light do you mean?');
    } });
    assert.equal((await t.voice.converse(new Uint8Array(200))).reply, 'Which light do you mean?');
    assert.deepEqual(t.requests.map(r => r.think), [true, false]); assert.equal(t.think().thought, 'none'); assert.equal(t.think().thinkCode, 'error', 'a timeout that is not the thinking budget is an error');

    const slow = localVoice({ utterance: 'Nodie, turn off the kitchen lights for me', extra: { homeAssistant: homeAssistant() }, chat: (body, _n, options) => body.think
        ? new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
        : say('Which light do you mean?') });
    const started = Date.now();
    assert.equal((await slow.voice.converse(new Uint8Array(200))).reply, 'Which light do you mean?');
    assert.ok(Date.now() - started < thinking.THINK_BUDGET_MS + 2500, 'the thinking budget ends the pass');
    assert.equal(slow.think().thinkCode, 'budget');

    const c = localVoice({ utterance: 'Nodie, turn off the kitchen lights for me', extra: { homeAssistant: homeAssistant() }, chat: (_body, _n, options) => new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })) });
    const pending = c.voice.converse(new Uint8Array(200));
    await new Promise(resolve => setTimeout(resolve, 20));
    c.voice.cancel();
    await assert.rejects(pending, { code: 'cancelled' });
    assert.equal(c.requests.length, 1, 'no fast fallback after a cancel');
});

test('local Never and Always, small talk, and models without a thinking switch', async () => {
    const never = localVoice({ mode: 'never', utterance: 'Nodie, turn off the kitchen lights', extra: { homeAssistant: homeAssistant() }, chat: body => { assert.equal(body.think, false); return say('Which light?'); } });
    await never.voice.converse(new Uint8Array(200)); assert.equal(never.think().thinkCode, 'never');

    const always = localVoice({ mode: 'always', utterance: 'Hello', chat: body => { assert.equal(body.think, true); return say('Hello there!'); } });
    await always.voice.converse(new Uint8Array(200)); assert.equal(always.think().thought, 'always');

    // A thinking pass that answers in plain text is the reply: no second pass, thinking or not.
    const plain = localVoice({ mode: 'always', utterance: 'Hello', chat: body => { assert.equal(body.think, true); return Response.json({ message: { thinking: 'SECRET', content: 'Hello there!' } }); } });
    assert.equal((await plain.voice.converse(new Uint8Array(200))).reply, 'Hello there!');
    assert.equal(plain.requests.length, 1); assert.ok(!JSON.stringify(plain.logs).includes('SECRET'));

    const chat = localVoice({ utterance: 'Thanks Nodie', chat: body => { assert.equal(body.think, false); return say("You're welcome!"); } });
    await chat.voice.converse(new Uint8Array(200)); assert.equal(chat.think().thinkCode, 'small-talk');

    const other = localVoice({ mode: 'always', model: 'gemma4:e4b', utterance: 'Hello', chat: body => { assert.equal(body.think, undefined, 'no think field for a model without one'); return say('Hi!'); } });
    await other.voice.converse(new Uint8Array(200)); assert.equal(other.think().thinkCode, 'unsupported');
});

test('the diagnostic log keeps only thinking codes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-think-log-'));
    try {
        new Logger(dir).write('info', 'voice.think', { thought: 'retry', thinkCode: 'skill', bucket: '1-3s', reasoning: 'SECRET', reply: 'SECRET' });
        const line = fs.readFileSync(path.join(dir, 'nodie.jsonl'), 'utf8');
        assert.doesNotMatch(line, /SECRET/);
        assert.deepEqual((({ thought, thinkCode, bucket }) => ({ thought, thinkCode, bucket }))(JSON.parse(line)), { thought: 'retry', thinkCode: 'skill', bucket: '1-3s' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
