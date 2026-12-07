/** Read-only Jellyfin MCP stdio bridge for the Unmute backend, built on the integration kit. Credentials arrive only via the generated private MCP config env. */
const kit = require('./kit/index.cjs');
const { createJellyfin, createJellyfinHost, configFromEnv } = require('./jellyfin-core.cjs');

/** Build the MCP handler around an injectable Jellyfin client for transport-level tests. */
function createJellyfinServer(jellyfin) {
    return kit.createMcpServer(createJellyfinHost(jellyfin), { name: 'nodie-jellyfin-readonly' });
}

async function run() {
    // Take the credentials out of the environment first (child processes never inherit them),
    // then validate lazily so a bad config yields a spoken "not set up" instead of a crashed bridge.
    const env = kit.takeEnv({ prefix: 'JELLYFIN_' });
    const allowRemote = kit.allowRemoteFromEnv();
    let cached;
    const jellyfin = createJellyfin({ config: () => cached || (cached = configFromEnv(env)), allowRemote });
    await kit.serveStdio(createJellyfinServer(jellyfin), { label: 'Read-only Jellyfin bridge' });
}
if (require.main === module) run();
module.exports = { createJellyfinServer };
