/**
 * The Jellyseerr bridge entry for the private generated MCP config (generated/mcp.json, mode 600).
 * Reads ~/.config/nodie/jellyseerr.json ({url, userId, apiKey?}); the key may instead be supplied
 * for this run as JELLYSEERR_API_KEY. Registered through connections/jellyseerr.cjs, so
 * prepare-memory.cjs includes it; it can also be run on its own:
 *   node prepare-jellyseerr.cjs [config-path] [docker-hostname]
 *   node prepare-jellyseerr.cjs --remove   (drop the entry and its key)
 * A loopback URL is rewritten to host.docker.internal (compose.jellyseerr.yml maps it to the host
 * gateway) unless a Docker-network hostname for the Jellyseerr container is given. A public IP is
 * refused here unless the owner allowed remote connections; a name is checked by the bridge on
 * every request.
 */
const fs = require('node:fs');
const path = require('node:path');
const { staticRefusal, allowRemoteConnections, allowRemoteAi } = require('./kit/index.cjs');
const { loadConfig, DEFAULT_CONFIG_PATH } = require('./jellyseerr-core.cjs');

const OUTPUT = path.join(__dirname, 'generated/mcp.json');
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/** The entry for a validated {url, apiKey, userId?} (also used by Settings → Connections). */
function jellyseerrServerEntry(config, host, { allowRemote = false, allowRemoteAi: remoteModel = false } = {}) {
    if (!allowRemote && staticRefusal(config.url)) throw new Error('Jellyseerr must be on the local network (set NODIE_ALLOW_REMOTE_CONNECTIONS=1 to allow it). mcp.json was not changed.');
    const url = new URL(config.url);
    if (LOOPBACK.includes(url.hostname)) url.hostname = host || 'host.docker.internal';
    else if (host) url.hostname = host;
    return { command: 'node', args: ['/app/nodie/jellyseerr-mcp.cjs'], env: {
        JELLYSEERR_URL: url.toString().replace(/\/$/, ''), JELLYSEERR_API_KEY: config.apiKey,
        ...(config.userId ? { JELLYSEERR_USER_ID: String(config.userId) } : {}),
        ...(allowRemote ? { NODIE_ALLOW_REMOTE_CONNECTIONS: '1' } : {}),
        // The intent model is an AI endpoint: its own switch, as in local voice.
        ...(remoteModel ? { NODIE_ALLOW_REMOTE_AI: '1' } : {}),
        // Expanded by Unmute's MCP manager from the backend's own LLM settings. Empty means every
        // request is refused (fail closed); override with NODIE_JELLYSEERR_INTENT_LLM_URL/MODEL.
        NODIE_INTENT_LLM_URL: process.env.NODIE_JELLYSEERR_INTENT_LLM_URL || '${KYUTAI_LLM_URL}', NODIE_INTENT_LLM_MODEL: process.env.NODIE_JELLYSEERR_INTENT_LLM_MODEL || '${KYUTAI_LLM_MODEL}',
        NODIE_INTENT_NUM_CTX: '${OLLAMA_NUM_CTX:-8192}'
    } };
}
/** The entry from the private file, or null when it is absent. Throws a code-only error otherwise. */
function jellyseerrMcpServer({ getConfig = () => null, configPath, host, env = process.env } = {}) {
    const file = configPath || getConfig('JELLYSEERR_CONFIG_PATH') || DEFAULT_CONFIG_PATH;
    const loaded = loadConfig(file, { apiKey: env.JELLYSEERR_API_KEY || getConfig('JELLYSEERR_API_KEY') || undefined });
    if (loaded.state === 'missing') return null;
    if (loaded.state !== 'ok') throw new Error(`Jellyseerr settings could not be used (${loaded.state}; need a chmod-600 JSON file with url and userId, and apiKey there or in JELLYSEERR_API_KEY). mcp.json was not changed.`);
    const switches = name => getConfig(name) || env[name];
    return jellyseerrServerEntry(loaded.config, host || getConfig('JELLYSEERR_DOCKER_HOST') || undefined, { allowRemote: allowRemoteConnections(switches), allowRemoteAi: allowRemoteAi(switches) });
}
function write(existing, output) {
    fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    fs.writeFileSync(output, JSON.stringify(existing), { mode: 0o600 });
    fs.chmodSync(output, 0o600);
}
function prepare({ configPath = DEFAULT_CONFIG_PATH, host, output = OUTPUT, env = process.env } = {}) {
    const server = jellyseerrMcpServer({ configPath, host, env });
    if (!server) throw new Error(`Create ${configPath} (mode 600) with {"url": "...", "userId": <number>, "apiKey": "..."} first`);
    let existing = { mcpServers: {} };
    try { existing = JSON.parse(fs.readFileSync(output, 'utf8')); } catch { /* first server */ }
    existing.mcpServers = { ...(existing.mcpServers || {}), jellyseerr: server };
    write(existing, output);
    return output;
}
function remove(output = OUTPUT) {
    let existing;
    try { existing = JSON.parse(fs.readFileSync(output, 'utf8')); } catch { return false; }
    if (!existing.mcpServers?.jellyseerr) return false;
    delete existing.mcpServers.jellyseerr;
    write(existing, output);
    return true;
}
if (require.main === module && process.argv[2] === '--remove') {
    console.log(remove() ? 'Jellyseerr removed from the private MCP configuration.' : 'No Jellyseerr entry to remove.');
} else if (require.main === module) {
    try { prepare({ ...(process.argv[2] ? { configPath: path.resolve(process.argv[2]) } : {}), host: process.argv[3] }); console.log('Private Jellyseerr configuration prepared.'); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
module.exports = { prepare, remove, jellyseerrMcpServer, jellyseerrServerEntry };
