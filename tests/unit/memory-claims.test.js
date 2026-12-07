/**
 * Honest memory claims and findable memories. Nod.ie said "I'll remember that one of your favourite
 * films is The Matrix", but a later search found nothing. Two fixes, tested here with invented data:
 * - a claim to have remembered/saved something is removed unless a save succeeded this turn
 *   (unmute-service/memory-claims.cjs; local voice has no write tool, so it says so plainly);
 * - the Unmute bridge's memory search drops filler words and ranks candidates by matched words, so
 *   an older memory holding the fact is not crowded out by newer ones that only share "the".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { claimsMemoryWrite, honestReply, NOT_SAVED_LINE, CANNOT_SAVE_LINE } = require('../../unmute-service/memory-claims.cjs');
const { createMemoryServer, searchTerms, searchWords, rankRows } = require('../../unmute-service/reverie-bridge.cjs');
const { LocalVoice } = require('../../lib/local-voice');
const corpus = require('../fixtures/memory-claims.json');

test('claims to remember or save are recognised; recall, questions and negations are not', () => {
    for (const text of corpus.claims) assert.equal(claimsMemoryWrite(text), true, text);
    for (const text of corpus.notClaims) assert.equal(claimsMemoryWrite(text), false, text);
});

test('an unconfirmed claim is replaced with a plain line; a confirmed one is kept', () => {
    const reply = "Great choice! I'll remember that one of your favourite films is The Matrix.";
    assert.deepEqual(honestReply(reply, { saved: false, canSave: true }), { reply: `Great choice! ${NOT_SAVED_LINE}`, changed: true });
    assert.deepEqual(honestReply(reply, { saved: false, canSave: false }), { reply: `Great choice! ${CANNOT_SAVE_LINE}`, changed: true });
    assert.deepEqual(honestReply(reply, { saved: true, canSave: true }), { reply, changed: false });
    assert.deepEqual(honestReply('The Matrix is a classic.', { saved: false }), { reply: 'The Matrix is a classic.', changed: false });
    assert.equal(honestReply("I'll remember that.", { canSave: false }).reply, CANNOT_SAVE_LINE);
});

test('local voice cannot save, so "I\'ll remember" becomes "I can\'t save" in what is spoken and kept', async () => {
    let spoken, body; const wav = Buffer.alloc(44); wav.write('RIFF');
    const values = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'test-model' };
    const voice = new LocalVoice({ config: (key, fallback) => values[key] || fallback, fetchImpl: async (url, options) => {
        if (url.includes('transcriptions')) return Response.json({ text: 'Nodie, remember that one of my favourite films is The Matrix.' });
        if (url.includes('/api/chat')) { body = JSON.parse(options.body); return Response.json({ message: { tool_calls: [{ function: { name: 'respond_to_user', arguments: { reply: "Brilliant! I'll remember that one of your favourite films is The Matrix." } } }] } }); }
        spoken = JSON.parse(options.body).text; return new Response(wav);
    } });
    const result = await voice.converse(new Uint8Array(200));
    assert.equal(result.reply, `Brilliant! ${CANNOT_SAVE_LINE}`);
    assert.equal(spoken, result.reply);
    assert.equal(voice.history.at(-1).content, result.reply, 'the history holds what was actually said');
    assert.match(body.messages[0].content, /You cannot save new memories: if asked to remember something, say plainly that you can't save memories in this mode/);
});

/**
 * A stand-in for Reverie with its keyword-search behaviour: a memory matches when ANY query word is
 * found ANYWHERE in it, all matches score the same, newest first. Plus exact lookup and writes.
 */
function fakeReverie() {
    let clock = Date.parse('2026-01-01T00:00:00Z'), nextId = 1;
    const memories = [];
    const add = (label, props) => { const memory = { _id: nextId++, _labels: [label], created_at: new Date(clock += 60000).toISOString(), ...props }; memories.push(memory); return memory; };
    add('Person', { name: 'Sam Example', notes: 'Lives by the sea.' });
    // Twenty newer memories that only share filler words with "The Matrix" / "what's my favourite film?".
    for (let i = 0; i < 20; i++) add('Topic', { name: `Note ${i}`, notes: `The shed and my bike, item ${i}.` });
    const text = m => Object.entries(m).filter(([k, v]) => !k.startsWith('_') && typeof v === 'string').map(([, v]) => v).join(' ').toLowerCase();
    const calls = [];
    return {
        calls, memories,
        async callTool({ name, arguments: args }) {
            calls.push({ name, args });
            let value;
            if (name === 'search_memories' && args.search_mode === 'exact') value = memories.filter(m => m.name.toLowerCase() === args.query.toLowerCase() && (!args.label || m._labels.includes(args.label))).map(memory => ({ memory, connections: [] }));
            else if (name === 'search_memories') {
                const words = args.query.toLowerCase().split(/\s+/).filter(Boolean);
                value = memories.filter(m => words.some(w => text(m).includes(w))).sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, args.limit).map(memory => ({ memory, connections: [] }));
            } else if (name === 'update_memory') { const m = memories.find(x => x._id === args.nodeId); Object.assign(m, args.properties); value = { memory: m }; }
            else if (name === 'create_memory') value = { memory: add(args.label, args.properties) };
            else throw new Error(`unexpected ${name}`);
            return { content: [{ type: 'text', text: JSON.stringify(value) }] };
        }
    };
}
async function connectBridge(reverie) {
    const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
    const server = createMemoryServer(async () => reverie, { hybrid: false, authorizeSave: async () => true });
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(b); await client.connect(a);
    const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    return { call, close: async () => { await client.close(); await server.close(); } };
}

test('"one of my favourite films is The Matrix", then "what\'s my favourite film?" finds it', async () => {
    const reverie = fakeReverie();
    const bridge = await connectBridge(reverie);
    try {
        const saved = await bridge.call('save_memory', { name: 'Sam Example', label: 'Person', fact: 'One of my favourite films is The Matrix.' });
        assert.equal(saved.status, 'saved');
        assert.match(reverie.memories[0].notes, /One of my favourite films is The Matrix\. \[source=voice at=/);
        // Before this fix: Reverie's own top five for the raw question are all newer notes.
        const raw = (await reverie.callTool({ name: 'search_memories', arguments: { query: "what's my favourite film?", limit: 5, search_mode: 'keyword' } }));
        assert.ok(!JSON.parse(raw.content[0].text).some(r => r.memory.name === 'Sam Example'), 'the old search missed it');
        for (const query of ["what's my favourite film?", 'favourite film', 'The Matrix', 'my favourite films']) {
            const found = await bridge.call('search_memories', { query });
            assert.equal(found.status, 'ok');
            assert.equal(found.memories[0].memory.name, 'Sam Example', query);
            assert.ok(found.memories.length <= 5);
        }
        const asked = reverie.calls.filter(c => c.name === 'search_memories' && c.args.search_mode === 'keyword').at(-1).args;
        assert.equal(asked.query, 'favourite films', 'filler words are not sent');
        assert.equal(asked.limit, 25, 'more candidates than are returned');
    } finally { await bridge.close(); }
});

test('search words and ranking', () => {
    assert.deepEqual(searchWords("What's my favourite film?"), ['favourite', 'film']);
    assert.deepEqual(searchWords('The Matrix'), ['Matrix'], 'case kept for Reverie');
    assert.deepEqual(searchTerms('The Matrix'), ['matrix']);
    assert.deepEqual(searchWords('the'), ['the'], 'only filler: search for it anyway');
    const rows = [{ memory: { name: 'Shed', notes: 'film night' } }, { memory: { name: 'Sam', notes: 'Favourite film: Up', embedding: 'favourite favourite' } }, { memory: { name: 'Other' } }];
    assert.deepEqual(rankRows(rows, ['favourite', 'film']).map(r => r.memory.name), ['Sam', 'Shed', 'Other'], 'most matched words first; embeddings ignored; ties keep order');
});
