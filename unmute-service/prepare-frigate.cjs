/**
 * Private MCP server entry for the Frigate door skill, merged into generated/mcp.json by prepare-memory.cjs.
 * Reads ~/.config/nodie/frigate.json (or FRIGATE_CONFIG_PATH); returns null when it does not exist,
 * so the skill is strictly opt-in. Frigate must be on this machine or the home network unless
 * NODIE_ALLOW_REMOTE_AI=1. A loopback URL is rewritten to the Docker host gateway
 * (compose.frigate.yml adds host.docker.internal:host-gateway); override with FRIGATE_DOCKER_HOST.
 */
const { loadConfig, literalHostRefusal, DEFAULT_CONFIG_PATH } = require('./frigate-core.cjs');

function frigateMcpServer({ configPath = process.env.FRIGATE_CONFIG_PATH || DEFAULT_CONFIG_PATH, host = process.env.FRIGATE_DOCKER_HOST, allowRemote = ['1', 'true', 'yes'].includes(String(process.env.NODIE_ALLOW_REMOTE_AI || '').toLowerCase()) } = {}) {
    let config;
    try { config = loadConfig(configPath); }
    catch (error) {
        if (error.code === 'not-configured') return null;
        throw new Error(`Frigate settings could not be used (${error.code || 'unreadable'}; need a chmod-600 JSON file with url and cameras); fix or remove it. mcp.json was not changed.`);
    }
    const refused = allowRemote ? null : literalHostRefusal(config.url);
    if (refused) throw new Error(`Frigate must be on this machine or the home network (${refused}); set NODIE_ALLOW_REMOTE_AI=1 to override. mcp.json was not changed.`);
    const url = new URL(config.url);
    let trustedHost = null;
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) url.hostname = trustedHost = host || 'host.docker.internal';
    const settings = { cameras: config.cameras, labels: config.labels, zones: config.zones, timeZone: config.timeZone };
    return { command: 'node', args: ['/app/nodie/frigate-readonly.cjs'], env: { FRIGATE_URL: url.toString().replace(/\/$/, ''), FRIGATE_SETTINGS: JSON.stringify(settings), ...(config.token ? { FRIGATE_TOKEN: config.token } : {}),
        // The bridge re-checks every request; it may reach this gateway name only if it resolves privately.
        ...(trustedHost ? { FRIGATE_TRUSTED_HOST: trustedHost } : {}), ...(allowRemote ? { FRIGATE_ALLOW_REMOTE: '1' } : {}) } };
}
module.exports = { frigateMcpServer };
