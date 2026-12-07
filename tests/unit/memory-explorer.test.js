/**
 * Memory explorer, main process (lib/memory-explorer.js): read-only, fixed queries through
 * Reverie's query_memories tool, validated inputs, 20-row pages, display text only.
 * Sample data is invented.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createMemoryExplorer, relationPhrase, groupHeading, factText, QUERIES, PAGE } = require('../../lib/memory-explorer');

const NOW = Date.parse('2026-12-07T12:00:00Z');
const SECRET = 'hunter2-neo4j-password';
const result = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const person = (id, name, extra = {}) => ({ id, name, labels: ['Person'], updated: '2026-12-05T12:00:00Z', ...extra });

/** A fake Reverie client that answers the explorer's queries from canned rows. */
function fakeClient(answer) {
    const calls = [];
    return { calls, async callTool(call, _schema, options) { calls.push({ ...call, timeout: options?.timeout }); return result(answer(call.arguments.cypher, call.arguments.params)); } };
}

test('every query passes Reverie\'s own read-only guard', async () => {
    const guard = await import(pathToFileURL(path.resolve('node_modules/@knowall-ai/reverie/build/cypher-guard.js')).href);
    const texts = [QUERIES.countByLabel, QUERIES.listByLabel(40), QUERIES.entity, QUERIES.groups, QUERIES.countRelated, QUERIES.listRelated(0)];
    for (const cypher of texts) assert.equal(guard.readOnlyViolation(cypher), null, cypher);
    for (const cypher of texts) assert.doesNotMatch(cypher, /\b(CREATE|MERGE|SET|DELETE|REMOVE|DETACH)\b/);
});

test('a kind lists 20 memories at a time, by name, with description and last update', async () => {
    const rows = Array.from({ length: PAGE + 1 }, (_, i) => person(100 + i, `Person ${i}`, { description: i === 0 ? 'Plays the cello' : undefined, notes: i === 1 ? 'Met at the allotment' : undefined }));
    const client = fakeClient(cypher => cypher.includes('count(') ? [{ total: 57 }] : rows);
    const explorer = createMemoryExplorer(async () => client, { clock: () => NOW, timeout: 999 });
    const first = await explorer.list('Person', 0);
    assert.equal(first.status, 'ok');
    assert.equal(first.items.length, 20, 'one page');
    assert.deepEqual([first.from, first.to, first.total, first.hasMore], [1, 20, 57, true]);
    assert.deepEqual(first.items[0], { id: 100, name: 'Person 0', kind: 'Person', about: 'Plays the cello', updated: '2026-12-05T12:00:00.000Z', ago: '2 days ago' });
    assert.equal(first.items[1].about, 'Met at the allotment');
    assert.ok(client.calls.every(c => c.name === 'query_memories' && c.timeout === 999), 'only the read-only query tool');
    assert.deepEqual(client.calls[1].arguments.params, { label: 'Person' }, 'the label is a parameter, never Cypher text');
    await explorer.list('Person', 2);
    assert.match(client.calls.at(-1).arguments.cypher, /SKIP 40 LIMIT 21$/);
});

test('inputs are validated before anything is asked', async () => {
    const client = fakeClient(() => []);
    const explorer = createMemoryExplorer(async () => client);
    await assert.rejects(explorer.list('Person) DETACH DELETE (n'));
    await assert.rejects(explorer.list({ cypher: 'MATCH (n) RETURN n' }));
    await assert.rejects(explorer.entity('1 OR 1=1'));
    await assert.rejects(explorer.entity(-1));
    await assert.rejects(explorer.related(1, 'KNOWS]->() DELETE x //', true));
    await assert.rejects(explorer.related(1, 'KNOWS', 'yes'));
    assert.equal(client.calls.length, 0);
    // A silly page number is treated as the first page.
    await explorer.list('Person', -5); await explorer.list('Person', 1.5);
    assert.ok(client.calls.filter(c => /SKIP/.test(c.arguments.cypher)).every(c => /SKIP 0 /.test(c.arguments.cypher)));
});

test('a memory\'s page: its facts (no housekeeping or embeddings) and its links grouped by kind and direction', async () => {
    const props = {
        name: 'Alex Example', description: 'Likes long walks', favourite_colour: 'green', age: 41, pets: ['Rex', 'Moss'], created_at: '2026-11-01T00:00:00Z', updated_at: '2026-12-06T12:00:00Z',
        embedding: [0.1, 0.2], name_embedding: [0.3], embedding_model: 'm', password: SECRET, _internal: 'x', nested: { a: 1 }, notes: `x${'y'.repeat(2000)}\u0007`
    };
    const client = fakeClient(cypher => {
        if (cypher.includes('properties(n)')) return [{ id: 7, labels: ['Person'], props }];
        return [
            { type: 'HAS_PET', outgoing: true, total: 2, preview: [{ id: 8, name: 'Rex', labels: ['Animal'] }, { id: 9, name: 'Moss', labels: ['Animal'] }] },
            { type: 'PARENT_OF', outgoing: false, total: 1, preview: [{ id: 3, name: 'Sam Example', labels: ['Person'] }] },
            { type: 'bad type; DROP', outgoing: true, total: 1, preview: [] }
        ];
    });
    const page = await createMemoryExplorer(async () => client, { clock: () => NOW }).entity(7);
    assert.equal(page.status, 'ok');
    assert.equal(page.name, 'Alex Example'); assert.equal(page.kind, 'Person');
    assert.deepEqual(page.facts.map(f => f.label), ['Age', 'Description', 'Favourite colour', 'Notes', 'Pets']);
    assert.equal(page.facts.find(f => f.label === 'Pets').text, 'Rex, Moss');
    assert.ok(page.facts.find(f => f.label === 'Notes').text.length <= 600);
    assert.equal(page.addedAgo, '1 month ago'); assert.equal(page.updatedAgo, '1 day ago');
    assert.deepEqual(page.groups.map(g => g.heading), ['Has pet', 'Parent of Alex Example']);
    assert.deepEqual(page.groups[0].items, [{ id: 8, name: 'Rex', kind: 'Animal' }, { id: 9, name: 'Moss', kind: 'Animal' }]);
    const text = JSON.stringify(page);
    for (const banned of [SECRET, 'embedding', '0.1', '_internal', '\u0007']) assert.ok(!text.includes(banned), banned);
    assert.deepEqual(client.calls.map(c => c.arguments.params), [{ id: 7 }, { id: 7 }]);
});

test('a memory that has gone, and a related list of one kind of link', async () => {
    const gone = await createMemoryExplorer(async () => fakeClient(() => [])).entity(5);
    assert.equal(gone.status, 'missing');
    const client = fakeClient(cypher => cypher.includes('count(') ? [{ total: 3 }] : [person(1, 'A'), person(2, 'B'), person(3, 'C')]);
    const linked = await createMemoryExplorer(async () => client, { clock: () => NOW }).related(7, 'LIKES_FILM', true, 0);
    assert.equal(linked.heading, 'Likes film');
    assert.deepEqual([linked.from, linked.to, linked.total, linked.hasMore], [1, 3, 3, false]);
    assert.deepEqual(client.calls[0].arguments.params, { id: 7, type: 'LIKES_FILM', outgoing: true });
});

test('failures give a plain reason, never the error text', async () => {
    const failing = createMemoryExplorer(async () => ({ callTool: async () => { throw new Error(`bolt://user:${SECRET}@db`); } }));
    const value = await failing.list('Person');
    assert.equal(value.status, 'unavailable');
    assert.doesNotMatch(JSON.stringify(value), new RegExp(SECRET));
    const toolError = await createMemoryExplorer(async () => ({ callTool: async () => ({ isError: true, content: [{ type: 'text', text: SECRET }] }) })).entity(1);
    assert.equal(toolError.status, 'unavailable'); assert.doesNotMatch(JSON.stringify(toolError), new RegExp(SECRET));
    assert.equal((await createMemoryExplorer(async () => null).list('Person')).status, 'unavailable');
});

test('wording', () => {
    assert.equal(relationPhrase('PARENT_OF'), 'Parent of');
    assert.equal(relationPhrase('likesFilm'), 'Likes film');
    assert.equal(groupHeading('HAS_PET', false, 'Rex'), 'Has pet Rex');
    assert.equal(factText({ a: 1 }), '');
    assert.equal(factText(true), 'Yes');
});

test('main.js: explorer IPC is Settings-only, read-only, and hidden on the TV until the owner shows names', () => {
    const main = require('node:fs').readFileSync('main.js', 'utf8');
    assert.match(main, /const explorerRead=work=>\(\.\.\.args\)=>sharedScreen\(\)&&!memoryNamesOnTv\?NAMES_HIDDEN:work\(\.\.\.args\);/);
    for (const channel of ['memory-list', 'memory-entity', 'memory-related']) assert.match(main, new RegExp(`handle\\('${channel}',explorerRead\\([^\\n]*\\),true\\);`));
    assert.match(main, /handle\('memory-names-on-tv',[^\n]*,true\);/);
    assert.match(main, /settingsWindow = null;\s*memoryNamesOnTv = false;/, 'names are hidden again when Settings closes');
    assert.doesNotMatch(require('node:fs').readFileSync('lib/memory-explorer.js', 'utf8'), /delete_memory|update_memory|create_memory|delete_connection/, 'no writes');
});
