/** Read-only calendar MCP stdio bridge for the Unmute backend, built on the integration kit. The configuration (with the private feed addresses) arrives only via the generated private MCP config env. */
const kit = require('./kit/index.cjs');
const { createCalendar, createCalendarHost, configFromEnv } = require('./calendar-core.cjs');

/** Build the MCP handler around an injectable calendar client for transport-level tests. */
function createCalendarServer(calendar) {
    return kit.createMcpServer(createCalendarHost(calendar), { name: 'nodie-calendar-readonly' });
}

async function run() {
    // Read CALENDAR_CONFIG and remove it (and every CALENDAR_ variable) from the environment first,
    // so a child process never inherits it; a bad config yields a spoken "not set up" per call.
    let loaded;
    try { loaded = { config: configFromEnv() }; } catch (error) { loaded = { error }; }
    const allowRemote = kit.allowRemoteFromEnv();
    const calendar = createCalendar({ config: () => { if (loaded.error) throw loaded.error; return loaded.config; }, allowRemote: () => allowRemote });
    await kit.serveStdio(createCalendarServer(calendar), { label: 'Read-only calendar bridge' });
}
if (require.main === module) run();
module.exports = { createCalendarServer };
