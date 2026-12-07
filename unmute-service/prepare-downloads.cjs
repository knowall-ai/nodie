/** Private MCP server entry for the downloads skill, merged into generated/mcp.json by prepare-memory.cjs. */
const { loadConfig, staticRefusal } = require('./downloads-core.cjs');

/**
 * Returns {} when DOWNLOADS_CONFIG_PATH is unset, so the skill is strictly opt-in.
 * Loopback URLs are rewritten to the Docker host gateway (compose.downloads.yml adds
 * host.docker.internal:host-gateway); override with DOWNLOADS_DOCKER_HOST, e.g. a container name.
 * A public IP address is refused here unless the owner allowed remote connections
 * (NODIE_ALLOW_REMOTE_CONNECTIONS=1, or NODIE_ALLOW_REMOTE_AI=1); a name is checked by the bridge on every request.
 */
function downloadsMcpServers(getConfig) {
    const file = getConfig('DOWNLOADS_CONFIG_PATH');
    if (!file) return {};
    let config;
    try { config = loadConfig(file); }
    catch (error) { throw new Error(`Downloads credentials at DOWNLOADS_CONFIG_PATH could not be used (${error.code || 'unreadable'}; need a chmod-600 JSON file with sonarr/radarr and/or transmission); fix or unset it. mcp.json was not changed.`); }
    const allowRemote = require('./kit/hosts.cjs').allowRemoteConnections(getConfig);
    const host = getConfig('DOWNLOADS_DOCKER_HOST', 'host.docker.internal');
    const rewritten = {};
    for (const [name, entry] of Object.entries(config)) {
        if (!allowRemote && staticRefusal(entry.url)) throw new Error(`The ${name} URL is not on the local network (set NODIE_ALLOW_REMOTE_CONNECTIONS=1 to allow it). mcp.json was not changed.`);
        const url = new URL(entry.url);
        if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) url.hostname = host;
        rewritten[name] = { ...entry, url: url.toString().replace(/\/$/, '') };
    }
    const env = { DOWNLOADS_CONFIG: JSON.stringify(rewritten), ...(allowRemote ? { NODIE_ALLOW_REMOTE_AI: '1' } : {}) };
    return { downloads: { command: 'node', args: ['/app/nodie/downloads-readonly.cjs'], env } };
}
module.exports = { downloadsMcpServers };
