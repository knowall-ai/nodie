/** Private MCP server entry for the Jellyfin skill, merged into generated/mcp.json by prepare-memory.cjs. */
const { loadConfig } = require('./jellyfin-core.cjs');
const { staticRefusal, allowRemoteConnections } = require('./kit/hosts.cjs');

/**
 * Returns {} when JELLYFIN_CONFIG_PATH is unset, so the skill is strictly opt-in.
 * A loopback Jellyfin URL is rewritten to the Docker host gateway (compose.jellyfin.yml adds
 * host.docker.internal:host-gateway); override with JELLYFIN_DOCKER_HOST, e.g. a container name on ai-stack.
 * A public IP address is refused here unless the owner allowed remote connections
 * (NODIE_ALLOW_REMOTE_CONNECTIONS=1, or NODIE_ALLOW_REMOTE_AI=1); a name is checked by the bridge on every request.
 */
function jellyfinMcpServers(getConfig) {
    const file = getConfig('JELLYFIN_CONFIG_PATH');
    if (!file) return {};
    let config;
    try { config = loadConfig(file); }
    catch (error) { throw new Error(`Jellyfin credentials at JELLYFIN_CONFIG_PATH could not be used (${error.code || 'unreadable'}; need a chmod-600 JSON file with url and apiKey); fix or unset it. mcp.json was not changed.`); }
    const allowRemote = allowRemoteConnections(getConfig);
    if (!allowRemote && staticRefusal(config.url)) throw new Error('The Jellyfin URL is not on the local network (set NODIE_ALLOW_REMOTE_CONNECTIONS=1 to allow it). mcp.json was not changed.');
    return { jellyfin: jellyfinServerEntry(config, getConfig('JELLYFIN_DOCKER_HOST', 'host.docker.internal'), { allowRemote }) };
}
/** The entry for a validated {url, apiKey, userId?} (also used by Settings → Connections). */
function jellyfinServerEntry(config, host = 'host.docker.internal', { allowRemote = false } = {}) {
    const url = new URL(config.url);
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) url.hostname = host;
    const env = { JELLYFIN_URL: url.toString().replace(/\/$/, ''), JELLYFIN_API_KEY: config.apiKey, ...(config.userId ? { JELLYFIN_USER_ID: config.userId } : {}), ...(allowRemote ? { NODIE_ALLOW_REMOTE_AI: '1' } : {}) };
    return { command: 'node', args: ['/app/nodie/jellyfin-readonly.cjs'], env };
}
module.exports = { jellyfinMcpServers, jellyfinServerEntry };
