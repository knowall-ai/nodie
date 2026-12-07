/**
 * Read-only Reverie overview for Settings: connection status, counts by label and relationship
 * type, the latest few memory names, and a names-only search.
 *
 * Uses Reverie's own read-only tools (memory_stats, list_memory_labels, search_memories) over the
 * main process's existing MCP client. The payload holds only counts, names and times: never
 * credentials, connection details, raw error messages or memory contents.
 */
const LIMITS = { labels: 12, relationships: 8, recent: 5, search: 5, name: 80, query: 100 };
const TIMEOUT = 5000;
const CACHE_MS = 30000;
const PLURALS = { person: 'people', child: 'children', analysis: 'analyses', memory: 'memories' };
const REASONS = {
    'not-configured': "Memory isn't set up on this computer.",
    'no-file': "Memory isn't set up on this computer: its settings file is missing.",
    'bad-file': "Memory's settings file can't be read.",
    'no-credentials': "Memory's settings don't say how to connect.",
    unreachable: "The memory service isn't answering. It may be switched off.",
    timeout: 'The memory service took too long to answer.',
    failed: "The memory service couldn't say what it remembers."
};

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
// Names are display text only: strip control characters and clip.
const cleanName = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.name) : '';
const identifier = value => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(value);

function plural(word, n) {
    const lower = word.toLowerCase();
    if (n === 1) return lower;
    if (PLURALS[lower]) return PLURALS[lower];
    if (/[^aeiou]y$/.test(lower)) return `${lower.slice(0, -1)}ies`;
    if (/(s|x|z|ch|sh)$/.test(lower)) return `${lower}es`;
    return `${lower}s`;
}
/** "Person", 22 → "22 people"; "ProjectNote", 1 → "1 project note". */
function labelText(label, n) {
    const words = label.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').toLowerCase().split(' ');
    words.push(plural(words.pop(), n));
    return `${n} ${words.join(' ')}`;
}
/** "PARENT_OF", 5 → "5 links: parent"; "WORKS_AT", 1 → "1 link: works at". */
function relationshipText(type, n) {
    const words = type.toLowerCase().replace(/_/g, ' ').replace(/\s+of$/, '').trim();
    return `${n} link${n === 1 ? '' : 's'}: ${words}`;
}
function relativeTime(iso, now) {
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) return null;
    const seconds = Math.round((now - at) / 1000);
    if (seconds < 0) return 'just now';
    const steps = [[60, 'second'], [60, 'minute'], [24, 'hour'], [7, 'day'], [4.35, 'week'], [12, 'month'], [Infinity, 'year']];
    let value = seconds;
    for (const [size, unit] of steps) {
        if (value < size) return unit === 'second' ? 'just now' : `${Math.floor(value)} ${unit}${Math.floor(value) === 1 ? '' : 's'} ago`;
        value /= size;
    }
    return null;
}

/** Parse an MCP tool result's JSON text; tool errors and oversized results throw. */
function decode(result) {
    if (result?.isError) throw Object.assign(new Error('Tool failed'), { reason: 'failed', toolError: true });
    const text = (result?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    if (text.length > 2000000) throw Object.assign(new Error('Oversized result'), { reason: 'failed' });
    // A reply that isn't JSON is Reverie failing, not a bad setup file.
    try { return JSON.parse(text); } catch { throw Object.assign(new Error('Unreadable result'), { reason: 'failed' }); }
}

/** Map any failure to a fixed, secret-free reason code. Error messages are never passed on. */
function reasonFor(error) {
    if (error?.reason && REASONS[error.reason]) return error.reason;
    if (error?.code === 'ENOENT') return 'no-file';
    if (error instanceof SyntaxError) return 'bad-file';
    const message = String(error?.message || '');
    if (/credentials are not configured/i.test(message)) return 'no-credentials';
    if (/reverie is unavailable/i.test(message)) return 'unreachable';
    if (error?.code === -32001 || /timed? ?out/i.test(message)) return 'timeout';
    return 'failed';
}
function unavailable(code, now = Date.now()) {
    const status = code === 'not-configured' ? 'not-configured' : 'unavailable';
    return { status, reason: REASONS[code] || REASONS.failed, version: null, total: null, relationships: null, labels: [], relationshipTypes: [], recent: [], checkedAt: new Date(now).toISOString() };
}

/**
 * Pure summary of Reverie's answers. stats: memory_stats output (or list_memory_labels output as
 * { labels: [{label,count}], totalMemories }); recent: search_memories rows, newest first.
 */
function summarise({ stats, recent = [], version = null, now = Date.now() }) {
    const labelEntries = Array.isArray(stats?.labels)
        ? stats.labels.map(row => [row?.label, row?.count])
        : Object.entries(stats?.labels || {});
    const labels = labelEntries.filter(([label, n]) => identifier(label) && count(n) > 0)
        .map(([label, n]) => ({ label, count: count(n), text: labelText(label, count(n)) }))
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)).slice(0, LIMITS.labels);
    const relationshipTypes = Object.entries(stats?.relationship_types || {}).filter(([type, n]) => identifier(type) && count(n) > 0)
        .map(([type, n]) => ({ type, count: count(n), text: relationshipText(type, count(n)) }))
        .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type)).slice(0, LIMITS.relationships);
    const rows = (Array.isArray(recent) ? recent : []).map(row => row?.memory).filter(m => m && cleanName(m.name))
        .map(m => ({ name: cleanName(m.name), label: identifier(m._labels?.[0]) ? m._labels[0] : null, at: typeof m.created_at === 'string' && Number.isFinite(Date.parse(m.created_at)) ? new Date(Date.parse(m.created_at)).toISOString() : null }))
        .sort((a, b) => (b.at || '').localeCompare(a.at || '')).slice(0, LIMITS.recent)
        .map(m => ({ ...m, ago: m.at ? relativeTime(m.at, now) : null }));
    const total = stats?.nodes ?? stats?.totalMemories;
    return {
        status: 'connected', reason: null,
        version: typeof version === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(version) ? version : null,
        total: count(total), relationships: stats?.relationships === undefined ? null : count(stats.relationships),
        labels, relationshipTypes, recent: rows, checkedAt: new Date(now).toISOString()
    };
}

/** connect(): the main process's Reverie MCP client, or null when memory is not configured. */
function createMemoryOverview(connect, { timeout = TIMEOUT, cacheMs = CACHE_MS, clock = Date.now } = {}) {
    let cached = null, pending = null, countCache = null;
    const call = (client, name, args) => client.callTool({ name, arguments: args }, undefined, { timeout }).then(decode);
    async function fetch() {
        let client;
        try { client = await connect(); } catch (error) { return unavailable(reasonFor(error), clock()); }
        if (!client) return unavailable('not-configured', clock());
        try {
            // memory_stats arrived in Reverie 0.5; older servers reject it and only have list_memory_labels.
            // Connection failures and timeouts are not retried, so an outage is reported promptly.
            const stats = await call(client, 'memory_stats', {}).catch(error => {
                // Older servers report an unknown tool as a tool error, or as JSON-RPC
                // -32601 (method not found) / -32602 (invalid params).
                if (!error?.toolError && error?.code !== -32601 && error?.code !== -32602) throw error;
                return call(client, 'list_memory_labels', {}).then(rows => rows?.[0] || rows);
            });
            const recent = await call(client, 'search_memories', { limit: LIMITS.recent, depth: 0, search_mode: 'keyword' }).catch(() => []);
            let version = null;
            try { version = client.getServerVersion?.()?.version ?? null; } catch { /* optional */ }
            return summarise({ stats, recent, version, now: clock() });
        } catch (error) { return unavailable(reasonFor(error), clock()); }
    }
    return {
        /** Cached for a short while; refresh=true asks Reverie again. */
        async overview(refresh = false) {
            if (!refresh && cached && clock() - cached.at < cacheMs) return cached.value;
            if (!pending) pending = fetch().then(value => { cached = value.status === 'connected' ? { value, at: clock() } : null; return value; }).finally(() => { pending = null; });
            return pending;
        },
        /**
         * How many memories are linked to each person matched to a memory in Settings → People.
         * Only the explicit link is used (the memory's id, kept in the person links); names are
         * looked up exactly and must resolve to that same id, so nobody is matched by a similar
         * name. The count is the memories connected directly to that person. Counts only.
         * @param links [{ personId, memory: { id, name } }]
         * @returns {{status:'connected'|'not-configured'|'unavailable', counts:Object<string,number>}}
         */
        async personCounts(links) {
            const wanted = (Array.isArray(links) ? links : []).filter(link => typeof link?.personId === 'string' && Number.isSafeInteger(link.memory?.id) && link.memory.id >= 0 && typeof link.memory.name === 'string' && link.memory.name.trim()).slice(0, 64);
            const key = JSON.stringify(wanted.map(link => [link.personId, link.memory.id, link.memory.name]));
            if (countCache?.key === key && clock() - countCache.at < cacheMs) return countCache.value;
            let client;
            try { client = await connect(); } catch { return { status: 'unavailable', counts: {} }; }
            if (!client) return { status: 'not-configured', counts: {} };
            const counts = {};
            try {
                for (const link of wanted) {
                    const rows = await call(client, 'search_memories', { query: link.memory.name.slice(0, 160), label: 'Person', search_mode: 'exact', limit: 20, depth: 1 });
                    const row = (Array.isArray(rows) ? rows : []).find(r => r?.memory?._id === link.memory.id);
                    // A memory that has gone shows nothing rather than a guess.
                    if (!row) continue;
                    const ids = (Array.isArray(row.connections) ? row.connections : []).map(c => c?.memory?._id).filter(id => Number.isSafeInteger(id) && id !== link.memory.id);
                    counts[link.personId] = new Set(ids).size;
                }
            } catch { return { status: 'unavailable', counts: {} }; }
            const value = { status: 'connected', counts };
            countCache = { key, value, at: clock() };
            return value;
        },
        /** Top matching memory names and ids, to open in the explorer (no contents). */
        async search(query) {
            if (typeof query !== 'string') throw new Error('Invalid search');
            const text = query.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, LIMITS.query);
            if (!text) return { status: 'ok', matches: [] };
            let client;
            try { client = await connect(); } catch (error) { return { status: 'unavailable', reason: REASONS[reasonFor(error)], matches: [] }; }
            if (!client) return { status: 'unavailable', reason: REASONS['not-configured'], matches: [] };
            try {
                const rows = await call(client, 'search_memories', { query: text, limit: LIMITS.search, depth: 0, search_mode: 'keyword' });
                const matches = (Array.isArray(rows) ? rows : []).map(row => row?.memory).filter(m => m && cleanName(m.name)).slice(0, LIMITS.search)
                    .map(m => ({ name: cleanName(m.name), label: identifier(m._labels?.[0]) ? m._labels[0] : null, ...(Number.isSafeInteger(m._id) && m._id >= 0 ? { id: m._id } : {}) }));
                return { status: 'ok', matches };
            } catch (error) { return { status: 'unavailable', reason: REASONS[reasonFor(error)], matches: [] }; }
        }
    };
}

/** The TV is a shared screen: counts only, no memory names and no version. */
const forSharedScreen = value => ({ ...value, recent: [], version: null });
const SHARED_SCREEN_SEARCH = Object.freeze({ status: 'unavailable', reason: 'Finding a name works in Settings on the desktop.', matches: Object.freeze([]) });

module.exports = { forSharedScreen, SHARED_SCREEN_SEARCH, createMemoryOverview, summarise, unavailable, reasonFor, labelText, relationshipText, relativeTime, REASONS, LIMITS };
