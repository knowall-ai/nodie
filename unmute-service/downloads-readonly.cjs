/** Read-only download-progress MCP stdio bridge for the Unmute backend, built on the integration kit. Credentials arrive only via the generated private MCP config env. */
const kit = require('./kit/index.cjs');
const { createDownloads, createDownloadsHost, configFromEnv } = require('./downloads-core.cjs');

/** Build the MCP handler around an injectable client for transport-level tests. */
function createDownloadsServer(downloads) {
    return kit.createMcpServer(createDownloadsHost(downloads), { name: 'nodie-downloads-readonly' });
}

async function run() {
    // Take the credentials out of the environment first (so child processes never inherit them),
    // then validate lazily so a bad config yields a spoken "not set up" instead of a crashed bridge.
    const env = kit.takeEnv({ names: ['DOWNLOADS_CONFIG'] });
    const allowRemote = kit.allowRemoteFromEnv();
    let cached;
    const downloads = createDownloads({ config: () => cached || (cached = configFromEnv(env)), allowRemote });
    await kit.serveStdio(createDownloadsServer(downloads), { label: 'Read-only downloads bridge' });
}
if (require.main === module) run();
module.exports = { createDownloadsServer };
