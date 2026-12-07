/** Private MCP server entry for the Jellyfin skill, merged into generated/mcp.json by prepare-memory.cjs. */
const { loadConfig } = require('./jellyfin-core.cjs');

/**
 * Returns {} when JELLYFIN_CONFIG_PATH is unset, so the skill is strictly opt-in.
 * A loopback Jellyfin URL is rewritten to the Docker host gateway (compose.jellyfin.yml adds
 * host.docker.internal:host-gateway); override with JELLYFIN_DOCKER_HOST, e.g. a container name on ai-stack.
 */
function jellyfinMcpServers(getConfig) {
    const file = getConfig('JELLYFIN_CONFIG_PATH');
    if (!file) return {};
    const config = loadConfig(file);
    const url = new URL(config.url);
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) url.hostname = getConfig('JELLYFIN_DOCKER_HOST', 'host.docker.internal');
    const env = { JELLYFIN_URL: url.toString().replace(/\/$/, ''), JELLYFIN_API_KEY: config.apiKey, ...(config.userId ? { JELLYFIN_USER_ID: config.userId } : {}) };
    return { jellyfin: { command: 'node', args: ['/app/nodie/jellyfin-readonly.cjs'], env } };
}
module.exports = { jellyfinMcpServers };
