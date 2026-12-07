/** Read-only Frigate MCP stdio bridge for the Unmute backend, built on the integration kit: counts and times of door events, never images. The setup arrives only via the generated private MCP config env. */
const kit = require('./kit/index.cjs');
const { createFrigate, createFrigateHost, configFromEnv } = require('./frigate-core.cjs');

/** Build the MCP handler around an injectable client for transport-level tests. */
function createFrigateServer(frigate) {
    return kit.createMcpServer(createFrigateHost(frigate), { name: 'nodie-frigate-readonly' });
}

async function run() {
    // Read the setup first, then remove every FRIGATE_ variable, so child processes never inherit the token.
    // A bad setup yields a spoken "not set up" instead of a crashed bridge.
    let loaded;
    try { loaded = { config: configFromEnv() }; } catch (error) { loaded = { error }; }
    // The owner's switch, as prepare-frigate.cjs wrote it into this bridge's own environment.
    const allowRemote = kit.allowRemoteFromEnv();
    const frigate = createFrigate({ config: () => { if (loaded.error) throw loaded.error; return loaded.config; }, allowRemote: () => allowRemote });
    await kit.serveStdio(createFrigateServer(frigate), { label: 'Read-only Frigate bridge' });
}
if (require.main === module) run();
module.exports = { createFrigateServer };
