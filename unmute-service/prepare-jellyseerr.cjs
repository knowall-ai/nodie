/**
 * Add the Jellyseerr bridge to the private generated MCP config (generated/mcp.json, mode 600),
 * keeping any other configured servers. Reads ~/.config/nodie/jellyseerr.json ({url, userId,
 * apiKey?}); the key may instead be supplied for this run as JELLYSEERR_API_KEY.
 * Usage: node prepare-jellyseerr.cjs [config-path] [docker-hostname]
 *        node prepare-jellyseerr.cjs --remove   (drop the entry and its key)
 * A loopback URL is rewritten to host.docker.internal (compose.jellyseerr.yml maps it to the host
 * gateway) unless a Docker-network hostname for the Jellyseerr container is given. Addresses
 * outside the home network are refused unless NODIE_ALLOW_REMOTE_AI=1.
 */
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig, obviousRemote, DEFAULT_CONFIG_PATH } = require('./jellyseerr-core.cjs');

const OUTPUT = path.join(__dirname, 'generated/mcp.json');
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const allowRemote = env => ['1', 'true', 'yes'].includes(String(env.NODIE_ALLOW_REMOTE_AI || '').toLowerCase());

/** The MCP server entry for generated/mcp.json, or null when no private config exists. Throws a code-only error otherwise. */
function jellyseerrMcpServer({ configPath = DEFAULT_CONFIG_PATH, host, env = process.env } = {}) {
    if (!fs.existsSync(configPath)) return null;
    let config;
    try { config = loadConfig(configPath, { apiKey: env.JELLYSEERR_API_KEY }); }
    catch (error) { throw new Error(`Jellyseerr settings could not be used (${error.code || 'unreadable'}; need a chmod-600 JSON file with url and userId, and apiKey there or in JELLYSEERR_API_KEY). mcp.json was not changed.`); }
    const remote = allowRemote(env);
    if (!remote && obviousRemote(config.url)) throw new Error('Jellyseerr must be on this machine or the home network (set NODIE_ALLOW_REMOTE_AI=1 to override). mcp.json was not changed.');
    const url = new URL(config.url);
    let alias;
    if (LOOPBACK.includes(url.hostname)) { url.hostname = host || 'host.docker.internal'; alias = url.hostname; }
    else if (host) url.hostname = host;
    return { command: 'node', args: ['/app/nodie/jellyseerr-mcp.cjs'], env: {
        JELLYSEERR_URL: url.toString().replace(/\/$/, ''), JELLYSEERR_API_KEY: config.apiKey,
        ...(config.userId ? { JELLYSEERR_USER_ID: String(config.userId) } : {}),
        // Only the Docker alias standing in for a loopback address skips the in-container private-host check.
        ...(alias ? { JELLYSEERR_HOST_ALIAS: alias } : {}),
        ...(remote ? { JELLYSEERR_ALLOW_REMOTE: '1' } : {}),
        // Expanded by Unmute's MCP manager from the backend's own LLM settings. Empty means every
        // request is refused (fail closed); override with NODIE_JELLYSEERR_INTENT_LLM_URL/MODEL.
        JELLYSEERR_INTENT_LLM_URL: env.NODIE_JELLYSEERR_INTENT_LLM_URL || '${KYUTAI_LLM_URL}', JELLYSEERR_INTENT_LLM_MODEL: env.NODIE_JELLYSEERR_INTENT_LLM_MODEL || '${KYUTAI_LLM_MODEL}',
        JELLYSEERR_INTENT_NUM_CTX: '${OLLAMA_NUM_CTX:-8192}'
    } };
}
/** For prepare-memory.cjs: {} when not configured, so the skill is strictly opt-in. */
function jellyseerrMcpServers(getConfig, env = process.env) {
    const server = jellyseerrMcpServer({ configPath: getConfig('JELLYSEERR_CONFIG_PATH') || DEFAULT_CONFIG_PATH, host: getConfig('JELLYSEERR_DOCKER_HOST') || undefined, env: { ...env, NODIE_ALLOW_REMOTE_AI: getConfig('NODIE_ALLOW_REMOTE_AI') || env.NODIE_ALLOW_REMOTE_AI } });
    return server ? { jellyseerr: server } : {};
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
module.exports = { prepare, remove, jellyseerrMcpServer, jellyseerrMcpServers };
