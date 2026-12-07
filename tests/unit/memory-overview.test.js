const test = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryOverview, summarise, reasonFor, labelText, relationshipText, relativeTime, REASONS } = require('../../lib/memory-overview');

const NOW = Date.parse('2026-12-07T12:00:00Z');
const SECRET = 'hunter2-neo4j-password';
const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const row = (name, created, label = 'Person', extra = {}) => ({ memory: { _id: Math.floor(Math.random() * 1e6), _labels: [label], name, created_at: created, notes: 'private notes', ...extra }, connections: [] });
const STATS = { nodes: 39, relationships: 12, labels: { Person: 22, Animal: 3, Place: 5, Project: 4, Fact: 5 }, relationship_types: { PARENT_OF: 5, KNOWS: 6, WORKS_AT: 1 }, embedded: 0, embedder: null, orphans: 2 };
const RECENT = [row('Alice', '2026-12-07T11:58:00Z'), row('Rex', '2026-12-06T12:00:00Z', 'Animal'), row('Old note', '2025-01-01T00:00:00Z', 'Fact'), row('Bob', '2026-12-07T09:00:00Z')];

function fakeClient({ stats = STATS, recent = RECENT, failStats = false, missingStats = false, version = '0.5.2', search } = {}) {
    const calls = [];
    return {
        calls,
        getServerVersion: () => ({ name: 'reverie', version }),
        async callTool(call, _schema, options) {
            calls.push({ ...call, timeout: options?.timeout });
            if (call.name === 'memory_stats') {
                if (failStats) throw new Error(`connect ECONNREFUSED bolt://user:${SECRET}@db:7687`);
                if (missingStats) return { isError: true, content: [{ type: 'text', text: 'Unknown tool' }] };
                return result(stats);
            }
            if (call.name === 'list_memory_labels') return result([{ labels: [{ label: 'Person', count: 2 }], totalMemories: 2 }]);
            if (call.name === 'search_memories') return result(call.arguments.query ? (search || []) : recent);
            throw new Error('unexpected tool');
        }
    };
}

test('summarises totals, kinds and relationships with plain-language text', () => {
    const s = summarise({ stats: STATS, recent: RECENT, version: '0.5.2', now: NOW });
    assert.equal(s.status, 'connected');
    assert.equal(s.total, 39);
    assert.equal(s.relationships, 12);
    assert.equal(s.version, '0.5.2');
    assert.deepEqual(s.labels.map(l => l.text), ['22 people', '5 facts', '5 places', '4 projects', '3 animals']);
    assert.deepEqual(s.relationshipTypes.map(r => r.text), ['6 links: knows', '5 links: parent', '1 link: works at']);
});

test('recent memories are newest first with relative times, names only', () => {
    const s = summarise({ stats: STATS, recent: RECENT, now: NOW });
    assert.deepEqual(s.recent.map(m => m.name), ['Alice', 'Bob', 'Rex', 'Old note']);
    assert.deepEqual(s.recent.map(m => m.ago), ['2 minutes ago', '3 hours ago', '1 day ago', '1 year ago']);
    assert.equal(s.recent[2].label, 'Animal');
    assert.ok(s.recent.every(m => Object.keys(m).sort().join() === 'ago,at,label,name'));
    assert.doesNotMatch(JSON.stringify(s), /private notes/);
});

test('output is bounded and names are cleaned', () => {
    const labels = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`Kind${i}`, i + 1]));
    const recent = Array.from({ length: 20 }, (_, i) => row(`N${i}\u0007${'x'.repeat(200)}`, new Date(NOW - i * 1000).toISOString()));
    const s = summarise({ stats: { nodes: 1, labels, relationship_types: labels }, recent, now: NOW });
    assert.equal(s.labels.length, 12);
    assert.equal(s.relationshipTypes.length, 8);
    assert.equal(s.recent.length, 5);
    assert.ok(s.recent.every(m => m.name.length <= 80 && !/\u0007/.test(m.name)));
});

test('ignores malformed counts, labels and versions', () => {
    const s = summarise({ stats: { nodes: -4, labels: { Person: 'many', 'bad label; MATCH': 3, Place: 2 } }, recent: [{ memory: { name: '' } }, null], version: 'x'.repeat(50), now: NOW });
    assert.equal(s.total, 0);
    assert.equal(s.relationships, null);
    assert.deepEqual(s.labels.map(l => l.label), ['Place']);
    assert.deepEqual(s.recent, []);
    assert.equal(s.version, null);
});

test('label and relationship wording', () => {
    assert.equal(labelText('Person', 1), '1 person');
    assert.equal(labelText('Activity', 2), '2 activities');
    assert.equal(labelText('ProjectNote', 3), '3 project notes');
    assert.equal(relationshipText('PARENT_OF', 1), '1 link: parent');
    assert.equal(relativeTime('not a date', NOW), null);
    assert.equal(relativeTime(new Date(NOW + 5000).toISOString(), NOW), 'just now');
});

test('overview uses read-only tools with timeouts and caches briefly', async () => {
    const client = fakeClient();
    let clock = NOW;
    const overview = createMemoryOverview(async () => client, { clock: () => clock, timeout: 1234 });
    const first = await overview.overview();
    assert.equal(first.total, 39);
    assert.deepEqual(client.calls.map(c => c.name), ['memory_stats', 'search_memories']);
    assert.ok(client.calls.every(c => c.timeout === 1234));
    assert.deepEqual(client.calls[1].arguments, { limit: 5, depth: 0, search_mode: 'keyword' });
    await overview.overview();
    assert.equal(client.calls.length, 2, 'cached');
    await overview.overview(true);
    assert.equal(client.calls.length, 4, 'refresh asks again');
    clock += 60000; await overview.overview();
    assert.equal(client.calls.length, 6, 'cache expires');
});

test('falls back to list_memory_labels on servers without memory_stats', async () => {
    const overview = createMemoryOverview(async () => fakeClient({ missingStats: true }));
    const s = await overview.overview();
    assert.equal(s.status, 'connected');
    assert.equal(s.total, 2);
    assert.equal(s.relationships, null);
    assert.deepEqual(s.labels.map(l => l.text), ['2 people']);
});

test('not configured and unavailable states carry friendly, secret-free reasons', async () => {
    const none = await createMemoryOverview(async () => null).overview();
    assert.equal(none.status, 'not-configured');
    assert.equal(none.reason, REASONS['not-configured']);
    assert.equal(none.total, null);

    const down = await createMemoryOverview(async () => { throw new Error('Reverie is unavailable'); }).overview();
    assert.equal(down.status, 'unavailable');
    assert.equal(down.reason, REASONS.unreachable);

    const leaky = await createMemoryOverview(async () => fakeClient({ failStats: true })).overview();
    assert.equal(leaky.status, 'unavailable');
    assert.doesNotMatch(JSON.stringify(leaky), new RegExp(SECRET));
    assert.doesNotMatch(JSON.stringify(leaky), /bolt|ECONNREFUSED/);

    assert.equal(reasonFor(Object.assign(new Error(`ENOENT /home/x/${SECRET}`), { code: 'ENOENT' })), 'no-file');
    assert.equal(reasonFor(new SyntaxError('Unexpected token')), 'bad-file');
    assert.equal(reasonFor(new Error('Reverie credentials are not configured')), 'no-credentials');
    assert.equal(reasonFor(Object.assign(new Error('Request timed out'), { code: -32001 })), 'timeout');
});

test('IPC payloads hold only counts, names and times', async () => {
    const client = fakeClient({ stats: { ...STATS, NEO4J_PASSWORD: SECRET, uri: 'bolt://db' }, search: [row('Alice Smith', '2026-12-01T00:00:00Z', 'Person', { email: 'alice@example.com', password: SECRET })] });
    const overview = createMemoryOverview(async () => client);
    const payload = JSON.stringify([await overview.overview(), await overview.search('alice')]);
    for (const banned of [SECRET, 'NEO4J', 'bolt://', 'alice@example.com', 'private notes']) assert.ok(!payload.includes(banned), banned);
    assert.deepEqual(Object.keys(await overview.overview()).sort(), ['checkedAt', 'labels', 'reason', 'recent', 'relationshipTypes', 'relationships', 'status', 'total', 'version']);
});

test('search returns names only, bounded, and validates input', async () => {
    const many = Array.from({ length: 9 }, (_, i) => row(`Match ${i}`, '2026-12-01T00:00:00Z', 'Place'));
    const client = fakeClient({ search: many });
    const overview = createMemoryOverview(async () => client);
    const found = await overview.search(`  ${'q'.repeat(300)}  `);
    assert.equal(found.matches.length, 5);
    assert.deepEqual(Object.keys(found.matches[0]).sort(), ['id', 'label', 'name'], 'name, kind and the id to open it in the explorer');
    assert.equal(found.matches[0].name, 'Match 0'); assert.equal(found.matches[0].label, 'Place');
    const call = client.calls.at(-1);
    assert.equal(call.arguments.query.length, 100);
    assert.equal(call.arguments.search_mode, 'keyword');
    assert.deepEqual(await overview.search('   '), { status: 'ok', matches: [] });
    await assert.rejects(overview.search({ cypher: 'MATCH (n) DETACH DELETE n' }));
    const off = await createMemoryOverview(async () => null).search('x');
    assert.equal(off.status, 'unavailable');
});

test('TV (shared screen): counts only, no memory names, no version, no name search', () => {
    const { forSharedScreen, SHARED_SCREEN_SEARCH } = require('../../lib/memory-overview');
    const full = summarise({ stats: { nodes: 3, relationships: 1, labels: { Person: 3 } }, recent: [{ memory: { name: 'Grandma Rose', _labels: ['Person'], created_at: '2026-01-01T00:00:00Z' } }], version: '0.5.2' });
    const shared = forSharedScreen(full);
    assert.equal(shared.total, 3); assert.deepEqual(shared.recent, []); assert.equal(shared.version, null);
    assert.doesNotMatch(JSON.stringify(shared), /Rose|0\.5\.2/);
    assert.deepEqual(SHARED_SCREEN_SEARCH.matches, []);
    const main = require('node:fs').readFileSync('main.js', 'utf8');
    assert.match(main, /sharedScreen\(\)\?memoryOverviewLib\.forSharedScreen\(value\):value/);
    assert.match(main, /sharedScreen\(\)\?memoryOverviewLib\.SHARED_SCREEN_SEARCH:memoryOverview\.search\(query\)/);
});

test('Memory fits the settings structure: declared in markup, under Advanced, reloads when opened, names desktop only', () => {
    const fs = require('node:fs');
    const html = fs.readFileSync('settings.html', 'utf8');
    const section = html.match(/<div class="section memory-overview"[^>]*>[^]*?\n    <\/div>\n/)[0];
    assert.match(section, /id="sec-memory" data-tv-name="Memory" data-tv-group="advanced"/);
    assert.match(section, /<h2>Memory<\/h2>/);
    assert.doesNotMatch(section, /Refresh|Reverie|v\d/);
    // Recent names and the name search sit inside one desktop-only block.
    const hidden = section.slice(section.indexOf('<div data-tv-hide>'));
    for (const id of ['memory-recent', 'memory-search', 'memory-results']) assert.ok(hidden.includes(`id="${id}"`), `${id} is desktop only`);
    assert.match(section, /id="memory-version"[^>]*data-tv-hide/);
    assert.doesNotMatch(fs.readFileSync('modules/settings-tv.js', 'utf8'), /'Memory'/, 'no NAMES map entry');
    assert.match(fs.readFileSync('settings.js', 'utf8'), /'sec-memory': \[\(\) => loadMemory\(true\)\]/);
});

test('plain reasons: no internal names', () => {
    for (const text of Object.values(REASONS)) assert.doesNotMatch(text, /Reverie|MCP|Neo4j|config/i);
});

test('a non-JSON reply is a Reverie failure, and JSON-RPC -32601/-32602 on memory_stats falls back to list_memory_labels', async () => {
    const text = value => ({ content: [{ type: 'text', text: value }] });
    const garbled = await createMemoryOverview(async () => ({ callTool: async () => text('<html>not json') })).overview();
    assert.equal(garbled.status, 'unavailable'); assert.equal(garbled.reason, REASONS.failed);
    for (const code of [-32601, -32602]) {
        const asked = [];
        const client = { callTool: async ({ name }) => {
            asked.push(name);
            if (name === 'memory_stats') throw Object.assign(new Error('Unknown tool'), { code });
            if (name === 'list_memory_labels') return text(JSON.stringify([{ labels: [{ label: 'Person', count: 2 }], totalMemories: 2 }]));
            return text('[]');
        } };
        const result = await createMemoryOverview(async () => client).overview();
        assert.equal(result.status, 'connected', `fell back on ${code}`); assert.equal(result.total, 2);
        assert.deepEqual(asked.slice(0, 2), ['memory_stats', 'list_memory_labels']);
    }
    // Other failures (e.g. a timeout) are not retried.
    const timeout = await createMemoryOverview(async () => ({ callTool: async () => { throw Object.assign(new Error('timed out'), { code: -32001 }); } })).overview();
    assert.equal(timeout.reason, REASONS.timeout);
});

test('person counts: only explicitly linked memories, matched by id, counts only', async () => {
    const calls = [];
    const person = (id, name, connections) => ({ memory: { _id: id, _labels: ['Person'], name, notes: 'private notes' }, connections: connections.map(c => ({ memory: { _id: c, name: `m${c}` }, relationship: 'KNOWS' })) });
    const client = { async callTool(call, _schema, options) {
        calls.push({ ...call.arguments, name: call.name, timeout: options?.timeout });
        // Two people called Alex: only the linked one (id 7) is counted.
        if (call.arguments.query === 'Alex') return result([person(3, 'Alex', [1, 2]), person(7, 'Alex', [1, 2, 3, 3, 7, 9])]);
        if (call.arguments.query === 'Sam') return result([person(5, 'Sam', [1])]);
        return result([]);
    } };
    let clock = 0;
    const overview = createMemoryOverview(async () => client, { clock: () => clock, timeout: 999 });
    const links = [{ personId: 'p-alex', memory: { id: 7, name: 'Alex' } }, { personId: 'p-sam', memory: { id: 99, name: 'Sam' } }, { personId: 'bad', memory: { id: -1, name: 'X' } }];
    const value = await overview.personCounts(links);
    assert.deepEqual(value, { status: 'connected', counts: { 'p-alex': 4 } }, 'distinct connections, not the person themselves; a memory that has gone shows nothing');
    assert.ok(calls.every(c => c.name === 'search_memories' && c.search_mode === 'exact' && c.label === 'Person' && c.timeout === 999));
    assert.equal(calls.length, 2, 'invalid links are not looked up');
    assert.doesNotMatch(JSON.stringify(value), /private notes|m1/);
    await overview.personCounts(links); assert.equal(calls.length, 2, 'cached briefly');
    clock = 60000; await overview.personCounts(links); assert.equal(calls.length, 4);
    assert.deepEqual(await createMemoryOverview(async () => null).personCounts(links), { status: 'not-configured', counts: {} });
    assert.deepEqual(await createMemoryOverview(async () => { throw new Error(SECRET); }).personCounts(links), { status: 'unavailable', counts: {} });
    const failing = { callTool: async () => { throw new Error(SECRET); } };
    assert.deepEqual(await createMemoryOverview(async () => failing).personCounts(links), { status: 'unavailable', counts: {} }, 'a failure shows nothing, not zero');
});
