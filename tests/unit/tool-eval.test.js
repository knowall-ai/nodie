// The tool-selection eval harness (scripts/tool-eval): it must never reach a host unless asked, never run a tool, and
// score a model's first answer as cases.json describes.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { main, runCase, parseArgs, loadCases, argsMatch, firstCall } = require('../../scripts/tool-eval/run.cjs');

const CASES = path.join(__dirname, '..', '..', 'scripts', 'tool-eval', 'cases.json');

test('tool eval: 20-35 valid cases covering lights, scenes, media counts, play, time and no-tool turns', () => {
    const cases = loadCases(CASES);
    assert.ok(cases.length >= 20 && cases.length <= 35, String(cases.length));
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
        assert.ok(results.some(r => r.id === 'lights-off-lounge' && r.offered > 0 && r.call.name === 'respond_to_user'), 'a light case reaches the model');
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
    assert.equal(wrong.toolOk, false); assert.equal(wrong.call.name, 'deferral');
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

test('tool eval: the Jellyfin film-count phrasings and the follow-up after a deferral; a deferral never scores', async () => {
    const cases = loadCases(CASES);
    for (const say of ['Hey Nodie, how many films are in jellyfin?', 'Hey Nody, how many films do I have in Jellyfin?', 'how many jelly fin films do we have?', 'yes, check it']) {
        const c = cases.find(x => x.say === say);
        assert.ok(c, say); assert.equal(c.tool, 'search_library', say); assert.deepEqual(c.args, { type: 'movie' }, say);
    }
    const follow = cases.find(x => x.say === 'yes, check it');
    assert.deepEqual(follow.history.map(m => m.role), ['user', 'assistant']);
    // The history reaches the model before the follow-up.
    const opts = parseArgs(['--model', 'qwen3.5:9b', '--think', 'never']);
    const seen = [];
    const right = await runCase(follow, 'baseline', opts, {}, async body => { seen.push(body); return { role: 'assistant', content: '', tool_calls: [{ function: { name: 'search_library', arguments: { type: 'movie' } } }] }; });
    assert.ok(seen[0].messages.some(m => m.role === 'assistant' && /when you ask me directly/.test(m.content)), 'the deferral is in the history sent');
    assert.equal(right.argsOk, true);
    // Scoping reads the history too, so the follow-up is still offered the Jellyfin tools.
    const scoped = [];
    await runCase(follow, 'scoped', opts, {}, async body => { scoped.push(body); return {}; });
    assert.ok(scoped[0].tools.some(t => t.function.name === 'search_library'), 'scoped follow-up keeps search_library');
    // A deferral, as text or as the spoken-reply tool, fails even a no-tool case.
    for (const answer of [{ role: 'assistant', content: 'I can check our Jellyfin library for you when you ask me directly.' }, { role: 'assistant', content: '', tool_calls: [{ function: { name: 'respond_to_user', arguments: { reply: 'I can check our Jellyfin library for you when you ask me directly.' } } }] }]) {
        assert.equal(firstCall(answer).name, 'deferral');
        assert.equal((await runCase(follow, 'baseline', opts, {}, async () => answer)).toolOk, false);
        assert.equal((await runCase({ id: 'chat', say: 'Hey Nodie, who made you?', tool: null, args: {} }, 'baseline', opts, {}, async () => answer)).toolOk, false);
    }
    assert.equal(firstCall({ role: 'assistant', content: 'You have 214 films.' }).name, 'respond_to_user');
});

test('tool eval: a case that needs a tool offered fails when the turn does not offer it', async () => {
    const c = loadCases(CASES).find(x => x.say === 'Hey, Nodie, how many films do I have in Jellyfin?');
    assert.ok(c); assert.deepEqual(c.offer, ['search_library']); assert.equal(c.tool, 'search_library');
    const opts = parseArgs(['--model', 'qwen3.5:9b', '--think', 'never']);
    const calls = { role: 'assistant', content: '', tool_calls: [{ function: { name: 'search_library', arguments: { type: 'movie' } } }] };
    const offered = await runCase(c, 'baseline', opts, {}, async () => calls);
    assert.equal(offered.argsOk, true); assert.deepEqual(offered.missing, []);
    // Offered nothing from Jellyfin (as the app's voice.tools trace showed): the case fails even if the answer names the tool.
    const notOffered = await runCase(c, 'baseline', opts, {}, async body => { body.tools = body.tools.filter(t => t.function.name !== 'search_library'); return calls; });
    assert.equal(notOffered.toolOk, false); assert.deepEqual(notOffered.missing, ['search_library']);
});
