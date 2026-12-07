/**
 * The connection registry: one line per connection. Everything else that used to list
 * integrations by hand is a view of these manifests:
 *   lib/connections.js CONNECTION_TYPES   rows with `status`
 *   lib/connection-kinds.js KINDS         connections with `settings`
 *   lib/connection-store.js SERVER_NAMES  Settings connections with a bridge
 *   prepare-memory.cjs mcpServers         every bridge's prepare(getConfig)
 *   lib/local-voice.js skills             connections with `local`
 *   connections.json                      a data-only copy (build.cjs), read by prepare-backend.py
 *                                         (tool results kept whole) and tools/toolbench
 * Order is the order Settings shows them in.
 */
const CONNECTIONS = Object.freeze([
    require('./voice.cjs'),
    require('./memory.cjs'),
    require('./jellyfin.cjs'),
    require('./downloads.cjs'),
    require('./home-assistant.cjs'),
    require('./weather.cjs'),
    require('./sofa.cjs'),
    require('./server-health.cjs'),
    require('./bitcoin.cjs'),
    require('./lnd.cjs'),
    require('./media-announcements.cjs'),
    require('./youtube.cjs')
]);

const ids = new Set();
for (const connection of CONNECTIONS) { if (ids.has(connection.id)) throw new Error(`Duplicate connection ${connection.id}`); ids.add(connection.id); }

const byId = id => CONNECTIONS.find(connection => connection.id === id) || null;
/** Settings connections whose bridge Settings writes into generated/mcp.json: { id: server }. */
const serverNames = () => Object.freeze(Object.fromEntries(CONNECTIONS.filter(c => c.settings && c.bridge?.serverEntry).map(c => [c.id, c.bridge.server])));
/** Every bridge's MCP server entries, for prepare-memory.cjs. Each prepare() returns {} when not set up. */
function mcpServers(getConfig) {
    const servers = {};
    for (const connection of CONNECTIONS) if (connection.bridge) Object.assign(servers, connection.bridge.prepare(getConfig));
    return servers;
}
/** Tool-name prefixes whose results the voice service keeps whole: every bridge uses the kit envelope. */
const condensePrefixes = () => CONNECTIONS.filter(c => c.bridge).map(c => `${c.bridge.server}.`);

/** The data-only view written to connections.json: no functions, no paths outside the repo, no secrets. */
function describe() {
    return {
        note: 'Generated from unmute-service/connections/*.cjs by `node unmute-service/connections/build.cjs`. Do not edit.',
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
