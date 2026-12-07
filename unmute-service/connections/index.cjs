/**
 * The connection registry: one line per connection. Everything else that used to list
 * integrations by hand is a view of these manifests:
 *   lib/connections.js CONNECTION_TYPES   rows with `status`
 *   lib/connection-kinds.js KINDS         connections with `settings`
 *   lib/connection-store.js SERVER_NAMES  Settings connections with a bridge
 *   prepare-memory.cjs mcpServers         every bridge's prepare(getConfig)
 *   lib/local-voice.js skills             connections with `local`
 *   build.cjs                             a data-only list printed when needed, for prepare-backend.py
 *                                         (tool results kept whole) and tools/toolbench
 *   settings.html / settings-copy.js      rows and their own words (name, description, doc, copy)
 * Order is the order Settings shows them in.
 */
const CONNECTIONS = Object.freeze([
    require('./voice.cjs'),
    require('./memory.cjs'),
    require('./jellyfin.cjs'),
    require('./downloads.cjs'),
    require('./home-assistant.cjs'),
    require('./weather.cjs'),
    require('./frigate.cjs'),
    require('./sofa.cjs'),
    require('./server-health.cjs'),
    require('./bitcoin.cjs'),
    require('./lnd.cjs'),
    require('./payments.cjs'),
    require('./media-announcements.cjs'),
    require('./youtube.cjs')
]);

const { checkEntry } = require('./helpers.cjs');

const ids = new Set(), servers = new Set(), options = new Set();
for (const connection of CONNECTIONS) {
    if (ids.has(connection.id)) throw new Error(`Duplicate connection ${connection.id}`);
    ids.add(connection.id);
    if (connection.bridge) { if (servers.has(connection.bridge.server)) throw new Error(`Duplicate bridge server ${connection.bridge.server}`); servers.add(connection.bridge.server); }
    if (connection.local) { if (options.has(connection.local.option)) throw new Error(`Duplicate local option ${connection.local.option}`); options.add(connection.local.option); }
}

const byId = id => CONNECTIONS.find(connection => connection.id === id) || null;
/** Settings connections whose bridge Settings writes into generated/mcp.json: { id: server }. */
const serverNames = () => Object.freeze(Object.fromEntries(CONNECTIONS.filter(c => c.settings && c.bridge?.serverEntry).map(c => [c.id, c.bridge.server])));
/**
 * Every bridge's MCP server entry, for prepare-memory.cjs, named by its manifest's `server` (the
 * tool prefix the voice service and the status check use). prepare() returns null when not set up.
 */
function mcpServers(getConfig) {
    const servers = {};
    for (const connection of CONNECTIONS) if (connection.bridge) {
        const entry = checkEntry(connection.id, connection.bridge.prepare(getConfig));
        if (entry) servers[connection.bridge.server] = entry;
    }
    return servers;
}
/** Tool-name prefixes whose results the voice service keeps whole: every bridge uses the kit envelope. */
const condensePrefixes = () => CONNECTIONS.filter(c => c.bridge).map(c => `${c.bridge.server}.`);

/** The data-only view build.cjs prints: no functions, no paths outside the repo, no secrets. */
function describe() {
    return {
        note: 'Generated from unmute-service/connections/*.cjs by `node unmute-service/connections/build.cjs`.',
        connections: CONNECTIONS.map(c => ({
            id: c.id,
            ...(c.name ? { name: c.name } : {}),
            ...(c.doc ? { doc: c.doc } : {}),
            fields: c.fields.map(field => ({ key: field.key, kind: field.kind, secret: field.kind === 'secret', required: Boolean(field.required) })),
            status: c.status?.probe || null,
            settings: Boolean(c.settings),
            local: c.local ? c.local.option : null,
            bridge: c.bridge ? { server: c.bridge.server, entry: c.bridge.entry, compose: c.bridge.compose || null, prefix: `${c.bridge.server}.`, tools: c.bridge.tools() } : null
        }))
    };
}

module.exports = { CONNECTIONS, byId, serverNames, mcpServers, condensePrefixes, describe };
