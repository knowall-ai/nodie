const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const dir = path.join(__dirname, '../../tools/toolbench');
const repo = path.join(__dirname, '../..');

test('toolbench extracts the Unmute MCP tool schemas from the repo', () => {
    const tools = JSON.parse(execFileSync('node', [path.join(dir, 'extract-tools.cjs'), repo], { encoding: 'utf8' }));
    const names = Object.values(tools).flat().map(t => t.function.name);
    for (const name of ['weather.get_weather_forecast', 'jellyfin.search_library', 'homeassistant.control_home_device', 'reverie.search_memories', 'sofa_screen'])
        assert.ok(names.includes(name), name);
    for (const t of Object.values(tools).flat()) assert.strictEqual(t.function.parameters.type, 'object');
});

test('every toolbench case (incl. audio-gate cases) names only real tools and has a unique id', () => {
    const tools = JSON.parse(execFileSync('node', [path.join(dir, 'extract-tools.cjs'), repo], { encoding: 'utf8' }));
    const names = new Set(Object.values(tools).flat().map(t => t.function.name));
    const cases = [...require(path.join(dir, 'cases.json')), ...require(path.join(dir, 'gate-cases.json'))];
    assert.strictEqual(new Set(cases.map(c => c.id)).size, cases.length);
    for (const c of cases) {
        for (const n of [c.expect_tool, ...(c.alt_tools || []), ...(c.allowed_tools || [])].filter(Boolean)) assert.ok(names.has(n), `${c.id}: ${n}`);
        assert.ok(['positive', 'negative', 'multi', 'context'].includes(c.kind), c.id);
        assert.strictEqual(c.messages.at(-1).role, 'user', c.id);
        if (c.gate) assert.ok(['silent', 'ask_or_answer', 'answer'].includes(c.gate), c.id);
    }
});
