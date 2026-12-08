// The tool-selection eval harness (scripts/tool-eval): it must never reach a host unless asked, never run a tool, and
// score a model's first answer as cases.json describes.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { main, runCase, parseArgs, loadCases, argsMatch, firstCall } = require('../../scripts/tool-eval/run.cjs');

const CASES = path.join(__dirname, '..', '..', 'scripts', 'tool-eval', 'cases.json');

test('tool eval: 20-30 valid cases covering lights, scenes, media counts, play, time and no-tool turns', () => {
    const cases = loadCases(CASES);
    assert.ok(cases.length >= 20 && cases.length <= 30, String(cases.length));
    for (const id of ['scene-sunset', 'count-films', 'play-film', 'time', 'dont-turn-off']) assert.ok(cases.some(c => c.id === id), id);
    assert.ok(cases.some(c => c.say === 'Hey Nodie, how many films are in jellyfin?'), "Ben's exact wake sentence");
});

test('tool eval: --run needs an explicit http(s) URL; nothing has a default host', () => {
    assert.throws(() => parseArgs(['--run']), /needs --ollama/);
    assert.throws(() => parseArgs(['--run', '--ollama', 'file:///etc/passwd']), /plain http/);
    assert.throws(() => parseArgs(['--run', '--ollama', 'http://user:pw@host:11434']), /plain http/);
    assert.equal(parseArgs([]).run, false);
    assert.deepEqual(parseArgs(['--models', 'a,b']).variants.slice(-2), ['model:a', 'model:b']);
});

test('tool eval: a dry run makes no network request at all and runs no tool', async () => {
    const saved = global.fetch; let fetched = 0;
    global.fetch = async () => { fetched++; throw new Error('no network in a dry run'); };
    try {
        const { summary, results } = await main(['--variants', 'baseline,scoped'], { log: () => {} });
        assert.equal(fetched, 0);
        assert.equal(summary.length, 2);
        assert.ok(results.every(r => r.call.name === 'respond_to_user'), 'every case reaches the model, the light cases too');
        assert.ok(results.some(r => r.id === 'lights-off-lounge' && r.fastPath && r.offered > 0), 'a light case falls through to the model');
        const scoped = summary.find(s => s.variant === 'scoped'), base = summary.find(s => s.variant === 'baseline');
        assert.ok(scoped.avgTools < base.avgTools, 'scoping offers fewer tools');
    } finally { global.fetch = saved; }
});

test('tool eval: scores the model\'s first answer, and never runs the tool it calls', async () => {
    const opts = parseArgs(['--model', 'qwen3.5:9b', '--think', 'never']);
    const c = { id: 'count-films', say: 'Hey Nodie, how many films are in jellyfin?', tool: 'search_library', args: { type: 'movie' } };
    const seen = [];
    const model = async body => { seen.push(body); return { role: 'assistant', content: '', tool_calls: [{ function: { name: 'search_library', arguments: { type: 'movie' } } }] }; };
    const right = await runCase(c, 'baseline', opts, {}, model);
    assert.equal(right.toolOk, true); assert.equal(right.argsOk, true);
    assert.ok(seen[0].tools.some(t => t.function.name === 'search_library'), 'the Jellyfin tools are offered on the wake turn');
    const wrong = await runCase(c, 'baseline', opts, {}, async () => ({ role: 'assistant', content: 'I can only count if you ask me to look.' }));
    assert.equal(wrong.toolOk, false); assert.equal(wrong.call.name, 'respond_to_user');
    // A no-tool case is not passed by a silent answer (a thinking pass that ran out of tokens).
    const time = { id: 'time', say: 'Hey Nodie, what time is it?', tool: null, args: {} };
    const silent = await runCase(time, 'baseline', opts, {}, async () => ({ role: 'assistant', content: '', thinking: '...' }));
    assert.equal(silent.toolOk, false); assert.equal(silent.call.name, 'empty');
    const spoken = await runCase(time, 'baseline', opts, {}, async () => ({ role: 'assistant', content: "It's ten past nine." }));
    assert.equal(spoken.toolOk, true);
    const described = [];
    await runCase(c, 'described', opts, { search_library: 'REPLACED' }, async body => { described.push(body); return {}; });
    assert.equal(described[0].tools.find(t => t.function.name === 'search_library').function.description, 'REPLACED');
});

test('tool eval: argument matching is a case-insensitive substring for text, exact for numbers, any-of for arrays', () => {
    assert.equal(argsMatch({ area: 'lounge' }, { area: 'The Lounge' }), true);
    assert.equal(argsMatch({ value: 30 }, { value: '30' }), true);
    assert.equal(argsMatch({ value: 30 }, { value: 31 }), false);
    assert.equal(argsMatch({ type: ['movie', 'any'] }, { type: 'any' }), true);
    assert.equal(argsMatch({ area: 'kitchen' }, {}), false);
    assert.deepEqual(firstCall({ tool_calls: [{ function: { name: 'x', arguments: '{"a":1}' } }] }), { name: 'x', args: { a: 1 } });
    assert.deepEqual(firstCall({ content: 'hi' }), { name: 'respond_to_user', args: {} });
    // Silence is not a reply: empty, thinking only, or respond_to_user with nothing to say.
    for (const message of [{ content: '' }, { content: '<think>hmm</think>' }, { content: '<think>ran out of tokens mid-thought' }, { content: '<THINKING>x</THINKING>' }, { content: '', thinking: 'long thoughts' }, null, { tool_calls: [{ function: { name: 'respond_to_user', arguments: { reply: '  ' } } }] }]) assert.equal(firstCall(message).name, 'empty', JSON.stringify(message));
});

test('tool eval: a weather case never reaches the weather service or any host in a dry run', async () => {
    const fs = require('node:fs'), os = require('node:os');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tool-eval-')), 'cases.json');
    fs.writeFileSync(file, JSON.stringify({ cases: [{ id: 'weather', say: 'Hey Nodie, will it rain tomorrow?', tool: null, args: {} }] }));
    const saved = global.fetch, https = require('node:https'), http = require('node:http');
    const savedHttps = https.request, savedHttp = http.request; let reached = 0;
    global.fetch = async () => { reached++; throw new Error('no network'); };
    https.request = (...a) => { reached++; return savedHttps(...a); }; http.request = (...a) => { reached++; return savedHttp(...a); };
    try {
        const { results } = await main(['--cases', file, '--variants', 'baseline'], { log: () => {} });
        assert.equal(results.length, 1);
        assert.equal(reached, 0, 'no request left the process');
    } finally { global.fetch = saved; https.request = savedHttps; http.request = savedHttp; fs.rmSync(path.dirname(file), { recursive: true, force: true }); }
});

test('tool eval: a thinking pass over budget falls back to the fast pass as in the app, and that answer is scored', async () => {
    const opts = parseArgs(['--model', 'qwen3.5:9b', '--think', 'always']);
    const c = { id: 'count-films', say: 'Hey Nodie, how many films are in jellyfin?', tool: 'search_library', args: { type: 'movie' } };
    const model = async body => {
        if (body.think) { const e = new Error('over budget'); e.name = 'TimeoutError'; throw e; }
        return { role: 'assistant', content: '', tool_calls: [{ function: { name: 'search_library', arguments: { type: 'movie' } } }] };
    };
    const r = await runCase(c, 'baseline', opts, {}, model);
    assert.deepEqual(r.passes, ['think', 'fast'], 'the fast pass ran after the thinking pass timed out');
    assert.equal(r.toolOk, true); assert.equal(r.argsOk, true);
});
