/**
 * Read-only memory explorer for Settings → Memory: browse a kind of memory ("22 people"), open one
 * memory to see what Nodie knows about it and what it is linked to, and keep following the links.
 *
 * Every read goes through Reverie's own read-only tool (query_memories: the query runs in a READ
 * transaction behind Reverie's read-only Cypher guard) over the main process's existing MCP client.
 * The Cypher here is fixed text; Settings only ever sends a label, a numeric memory id, a
 * relationship type and a page number, each validated before use. Nothing here writes.
 *
 * Payloads hold display text only: names, kinds, short descriptions, the memory's own facts, and
 * times. Embeddings and housekeeping properties are dropped; text is cleaned and clipped.
 */
const { relativeTime, REASONS, reasonFor } = require('./memory-overview');

const PAGE = 20;
const PREVIEW = 5;
const LIMITS = { groups: 40, facts: 24, factText: 600, name: 80, about: 140, key: 40 };
const TIMEOUT = 5000;
// Properties that are housekeeping, not something Nodie "knows". Embeddings are scrubbed by
// Reverie too; they are listed here so nothing large or opaque can slip through.
const HIDDEN = new Set(['name', 'status', 'embedding', 'name_embedding', 'embedding_model', 'embedded_at', 'created_at', 'updated_at', 'aliases', 'password', 'token', 'secret', 'api_key']);
// The properties that make a good one-line description, in order of preference.
const ABOUT = ['description', 'summary', 'role', 'relationship', 'type', 'notes'];

const identifier = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(value);
const memoryId = value => Number.isSafeInteger(value) && value >= 0;
const pageNumber = value => Number.isSafeInteger(value) && value >= 0 && value <= 10000 ? value : 0;
const clean = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';
const isoTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(Date.parse(value)).toISOString() : null;

/** "PARENT_OF" → "Parent of"; "HAS_PET" → "Has pet"; "likesFilm" → "Likes film". */
function relationPhrase(type) {
    const words = String(type).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim().toLowerCase();
    return words.charAt(0).toUpperCase() + words.slice(1);
}
/**
 * The heading for one group of links, read from the open memory's side. Outgoing: "Has pet" (Rex).
 * Incoming: "Has pet Rex" (Alice), so the direction is never ambiguous without a dictionary.
 */
function groupHeading(type, outgoing, name) {
    return outgoing ? relationPhrase(type) : `${relationPhrase(type)} ${name || 'this'}`.trim();
}
/** "favourite_film" → "Favourite film". */
const factLabel = key => relationPhrase(key).slice(0, LIMITS.key);
/** A property value as display text, or '' when it is not something to show. */
function factText(value) {
    if (typeof value === 'string') return clean(value, LIMITS.factText);
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    if (Array.isArray(value) && value.every(item => ['string', 'number'].includes(typeof item))) return clean(value.join(', '), LIMITS.factText);
    return '';
}
function about(row) {
    for (const key of ABOUT) { const text = clean(typeof row?.[key] === 'string' ? row[key] : '', LIMITS.about); if (text) return text; }
    return '';
}
const kindOf = labels => Array.isArray(labels) && identifier(labels[0]) ? labels[0] : null;

/** One row of a list: a memory to open. */
function summaryRow(row, now) {
    if (!memoryId(row?.id)) return null;
    const updated = isoTime(row.updated);
    return { id: row.id, name: clean(row.name, LIMITS.name) || 'Unnamed', kind: kindOf(row.labels), about: about(row), updated, ago: updated ? relativeTime(updated, now) : null };
}

/** Parse an MCP tool result's JSON text; tool errors and oversized results throw. */
function decode(result) {
    if (result?.isError) throw Object.assign(new Error('Tool failed'), { reason: 'failed' });
    const text = (result?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    if (text.length > 2000000) throw Object.assign(new Error('Oversized result'), { reason: 'failed' });
    try { return JSON.parse(text); } catch { throw Object.assign(new Error('Unreadable result'), { reason: 'failed' }); }
}

// Fixed, parameterised read-only queries. SKIP and LIMIT are validated integers written into the
// text (Reverie passes JSON numbers to Neo4j as floats, which SKIP/LIMIT reject).
const LIVE = "coalesce(n.status, '') <> 'archived'";
const ROW = (v) => `id(${v}) AS id, ${v}.name AS name, labels(${v}) AS labels, ${v}.description AS description, ${v}.summary AS summary, ${v}.role AS role, ${v}.relationship AS relationship, ${v}.type AS type, ${v}.notes AS notes, coalesce(${v}.updated_at, ${v}.created_at) AS updated`;
const BY_NAME = "toLower(toString(coalesce(name, ''))), id";
const Q = {
    countByLabel: `MATCH (n) WHERE $label IN labels(n) AND ${LIVE} RETURN count(n) AS total`,
    listByLabel: (skip) => `MATCH (n) WHERE $label IN labels(n) AND ${LIVE} RETURN ${ROW('n')} ORDER BY ${BY_NAME} SKIP ${skip} LIMIT ${PAGE + 1}`,
    entity: `MATCH (n) WHERE id(n) = toInteger($id) AND ${LIVE} RETURN id(n) AS id, labels(n) AS labels, properties(n) AS props`,
    groups: `MATCH (n)-[r]-(m) WHERE id(n) = toInteger($id) AND id(m) <> id(n) AND coalesce(m.status, '') <> 'archived'
WITH type(r) AS type, startNode(r) = n AS outgoing, m ORDER BY toLower(toString(coalesce(m.name, ''))), id(m)
WITH type, outgoing, collect(DISTINCT m) AS linked
RETURN type, outgoing, size(linked) AS total, [x IN linked[0..${PREVIEW}] | {id: id(x), name: x.name, labels: labels(x)}] AS preview
ORDER BY type, outgoing DESC LIMIT ${LIMITS.groups}`,
    countRelated: `MATCH (n)-[r]-(m) WHERE id(n) = toInteger($id) AND id(m) <> id(n) AND type(r) = $type AND (startNode(r) = n) = $outgoing AND coalesce(m.status, '') <> 'archived' RETURN count(DISTINCT m) AS total`,
    listRelated: (skip) => `MATCH (n)-[r]-(m) WHERE id(n) = toInteger($id) AND id(m) <> id(n) AND type(r) = $type AND (startNode(r) = n) = $outgoing AND coalesce(m.status, '') <> 'archived'
WITH DISTINCT m RETURN ${ROW('m')} ORDER BY ${BY_NAME} SKIP ${skip} LIMIT ${PAGE + 1}`
};

/** connect(): the main process's Reverie MCP client, or null when memory is not configured. */
function createMemoryExplorer(connect, { timeout = TIMEOUT, clock = Date.now } = {}) {
    async function read(work) {
        let client;
        try { client = await connect(); } catch (error) { return { status: 'unavailable', reason: REASONS[reasonFor(error)] }; }
        if (!client) return { status: 'unavailable', reason: REASONS['not-configured'] };
        const query = (cypher, params) => client.callTool({ name: 'query_memories', arguments: { cypher, params } }, undefined, { timeout }).then(decode).then(rows => (Array.isArray(rows) ? rows : []));
        try { return await work(query); } catch (error) { return { status: 'unavailable', reason: REASONS[reasonFor(error)] }; }
    }
    const paged = (rows, page, total) => {
        const now = clock();
        const items = rows.slice(0, PAGE).map(row => summaryRow(row, now)).filter(Boolean);
        return { page, pageSize: PAGE, total, from: items.length ? page * PAGE + 1 : 0, to: page * PAGE + items.length, hasMore: rows.length > PAGE, items };
    };
    return {
        /** One page (20) of the memories of one kind, by name. */
        list(label, page = 0) {
            if (!identifier(label)) return Promise.reject(new Error('Invalid memory kind'));
            const at = pageNumber(page);
            return read(async query => {
                const [counted] = await query(Q.countByLabel, { label });
                const rows = await query(Q.listByLabel(at * PAGE), { label });
                return { status: 'ok', label, ...paged(rows, at, Number.isSafeInteger(counted?.total) ? counted.total : null) };
            });
        },
        /** One memory: its facts, and what it is linked to, grouped by kind of link (first few of each). */
        entity(id) {
            if (!memoryId(id)) return Promise.reject(new Error('Invalid memory'));
            return read(async query => {
                const [row] = await query(Q.entity, { id });
                if (!row || !memoryId(row.id)) return { status: 'missing', reason: "Nodie doesn't remember this any more." };
                const props = row.props && typeof row.props === 'object' ? row.props : {};
                const name = clean(props.name, LIMITS.name) || 'Unnamed';
                const facts = Object.keys(props).filter(key => !HIDDEN.has(key) && !key.startsWith('_') && !/embedding/i.test(key)).sort()
                    .map(key => ({ label: factLabel(key), text: factText(props[key]) })).filter(fact => fact.text).slice(0, LIMITS.facts);
                const now = clock(), added = isoTime(props.created_at), updated = isoTime(props.updated_at);
                const groups = (await query(Q.groups, { id })).filter(g => identifier(g?.type) && typeof g.outgoing === 'boolean' && Number.isSafeInteger(g.total) && g.total > 0)
                    .map(g => ({
                        type: g.type, outgoing: g.outgoing, total: g.total, heading: groupHeading(g.type, g.outgoing, name),
                        items: (Array.isArray(g.preview) ? g.preview : []).filter(m => memoryId(m?.id)).map(m => ({ id: m.id, name: clean(m.name, LIMITS.name) || 'Unnamed', kind: kindOf(m.labels) }))
                    }));
                return {
                    status: 'ok', id: row.id, name, kind: kindOf(row.labels), facts, groups,
                    added, addedAgo: added ? relativeTime(added, now) : null, updated, updatedAgo: updated ? relativeTime(updated, now) : null
                };
            });
        },
        /** One page (20) of the memories linked to `id` by one kind of link, in one direction. */
        related(id, type, outgoing, page = 0) {
            if (!memoryId(id) || !identifier(type) || typeof outgoing !== 'boolean') return Promise.reject(new Error('Invalid link'));
            const at = pageNumber(page);
            return read(async query => {
                const [counted] = await query(Q.countRelated, { id, type, outgoing });
                const rows = await query(Q.listRelated(at * PAGE), { id, type, outgoing });
                return { status: 'ok', id, type, outgoing, heading: relationPhrase(type), ...paged(rows, at, Number.isSafeInteger(counted?.total) ? counted.total : null) };
            });
        }
    };
}

module.exports = { createMemoryExplorer, relationPhrase, groupHeading, factLabel, factText, summaryRow, QUERIES: Q, PAGE, PREVIEW, LIMITS };
