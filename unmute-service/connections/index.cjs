/**
 * The connection registry: every manifest file in this folder (<id>.cjs). Everything else that used to list
 * integrations by hand is a view of these manifests:
 *   lib/connections.js CONNECTION_TYPES   rows with `status`
 *   lib/connection-kinds.js KINDS         connections with `settings`
 *   lib/connection-store.js SERVER_NAMES  Settings connections with a bridge
 *   prepare-memory.cjs mcpServers         every bridge's prepare(getConfig)
 *   lib/local-voice.js skills             connections with `local`
 *   build.cjs                             a data-only list printed when needed, for prepare-backend.py
 *                                         (tool results kept whole) and tools/toolbench
 *   settings.html / settings-copy.js      rows and their own words (name, description, doc, copy)
 * Order (each manifest's `order`, then id) is the order Settings shows them in.
 */
const fs = require('node:fs');
const path = require('node:path');

// Every manifest in this folder: no hand-kept list, so integrations added in parallel never edit
// the same line. Settings order comes from each manifest's `order` (lower first), then its id.
// Only plain files named <id>.cjs count: a dotfile, a folder, a link or a copy such as
// jellyfin.bak.cjs is never loaded, because the name is checked before anything is required.
const NOT_MANIFESTS = new Set(['index.cjs', 'helpers.cjs', 'build.cjs']);
const MANIFEST_NAME = /^[a-z0-9-]+\.cjs$/;
function manifestFiles(dir) {
    return fs.readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isFile() && MANIFEST_NAME.test(entry.name) && !NOT_MANIFESTS.has(entry.name))
        .map(entry => entry.name).sort();
}
const CONNECTIONS = Object.freeze(manifestFiles(__dirname)
    .map(file => {
        const id = file.slice(0, -'.cjs'.length), manifest = require(path.join(__dirname, file));
        if (manifest?.id !== id) throw new Error(`Connection manifest ${file} must define id '${id}'`);
        return manifest;
    })
    .sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));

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
/** A bridge entry with the overlay marker added when this Docker host is on the tailnet (kit/hosts.cjs). */
function withOverlayMarker(entry) {
    const marker = require('../kit/hosts.cjs').overlayEnv();
    return Object.keys(marker).length ? { ...entry, env: { ...(entry.env || {}), ...marker } } : entry;
}
function mcpServers(getConfig) {
    const servers = {};
    for (const connection of CONNECTIONS) if (connection.bridge) {
        const entry = checkEntry(connection.id, connection.bridge.prepare(getConfig));
        if (entry) servers[connection.bridge.server] = withOverlayMarker(entry);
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

module.exports = { CONNECTIONS, withOverlayMarker, byId, serverNames, mcpServers, condensePrefixes, describe, manifestFiles };
