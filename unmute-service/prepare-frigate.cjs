/**
 * Private MCP server entry for the Frigate door skill (its connection manifest, connections/frigate.cjs,
 * hands it to prepare-memory.cjs). Reads FRIGATE_CONFIG_PATH or ~/.config/nodie/frigate.json and
 * returns null when neither exists, so the skill is strictly opt-in. A public IP address is refused
 * here unless the owner allowed remote connections (NODIE_ALLOW_REMOTE_CONNECTIONS=1, or
 * NODIE_ALLOW_REMOTE_AI=1); a name is checked, and the connection pinned, by the bridge on every
 * request. A loopback URL is rewritten to the Docker host gateway (compose.frigate.yml adds
 * host.docker.internal:host-gateway); override with FRIGATE_DOCKER_HOST.
 */
const { loadConfig, serialise, DEFAULT_CONFIG_PATH } = require('./frigate-core.cjs');
const { staticRefusal, allowRemoteConnections, DOCKER_HOST } = require('./kit/hosts.cjs');

function frigateMcpServer(getConfig = (key, fallback) => process.env[key] ?? fallback) {
    let config;
    try { config = loadConfig(getConfig('FRIGATE_CONFIG_PATH') || DEFAULT_CONFIG_PATH); }
    catch (error) {
        if (error.code === 'not-configured') return null;
        throw new Error(`Frigate settings could not be used (${error.code || 'unreadable'}; need a chmod-600 JSON file with url and cameras); fix or remove it. mcp.json was not changed.`);
    }
    const allowRemote = allowRemoteConnections(getConfig);
    if (!allowRemote && staticRefusal(config.url)) throw new Error('The Frigate address is not on the local network (set NODIE_ALLOW_REMOTE_CONNECTIONS=1 to allow it). mcp.json was not changed.');
    const url = new URL(config.url);
    if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) url.hostname = getConfig('FRIGATE_DOCKER_HOST') || DOCKER_HOST;
    const setup = { ...serialise(config), url: url.toString().replace(/\/$/, '') };
    return { command: 'node', args: ['/app/nodie/frigate-readonly.cjs'], env: { FRIGATE_CONFIG: JSON.stringify(setup), ...(allowRemote ? { NODIE_ALLOW_REMOTE_AI: '1' } : {}) } };
}
module.exports = { frigateMcpServer };
