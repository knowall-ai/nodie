/** Read-only calendar MCP stdio bridge for the Unmute backend. Configuration (with the private feed addresses) arrives only via the generated private MCP config env. */
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns/promises');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { createCalendar, configFromEnv, TOOLS } = require('./calendar-core.cjs');
// The same private-host guard as Reverie recall and the voice services (lib/ai-endpoints.js);
// compose.calendar.yml mounts it next to this file inside the container.
const { endpointRefusal, privateIp } = require(fs.existsSync(path.join(__dirname, 'ai-endpoints.js')) ? './ai-endpoints.js' : '../lib/ai-endpoints.js');

/**
 * prepare-calendar.cjs rewrites a loopback feed to host.docker.internal (the Docker host gateway).
 * It contains dots, so the shared guard would call it remote: accept it only when every address
 * it resolves to is private.
 */
function containerRefusal({ lookup: fallback = host => dns.lookup(host, { all: true }) } = {}) {
    return async (value, options = {}) => {
        // The caller's lookup records the addresses it returns, so the request is pinned to them.
        const lookup = options.lookup || fallback;
        let url;
        try { url = new URL(value); } catch { return 'bad-url'; }
        if (url.hostname === 'host.docker.internal' && !options.allowRemote) {
            try { const addresses = await lookup(url.hostname); return addresses.length && addresses.every(a => privateIp(a.address)) ? null : 'remote-host'; }
            catch { return 'dns-failed'; }
        }
        return endpointRefusal(value, { ...options, lookup });
    };
}

/** Build the MCP handler around an injectable calendar client for transport-level tests. */
function createCalendarServer(calendar) {
    const server = new Server({ name: 'nodie-calendar-readonly', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        const result = await calendar.call(request.params.name, request.params.arguments ?? {});
        return { ...(result.status === 'invalid' ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
    return server;
}

async function run() {
    let cached;
    const allowRemoteAll = ['1', 'true', 'yes'].includes(String(process.env.NODIE_ALLOW_REMOTE_AI || '').toLowerCase());
    // Validate lazily so a bad config yields a spoken "not set up" instead of a crashed bridge.
    const config = () => cached || (cached = configFromEnv());
    try { config(); } catch { /* reported per call */ }
    delete process.env.CALENDAR_CONFIG;
    const calendar = createCalendar({ config, refusal: containerRefusal(), allowRemoteAll });
    const server = createCalendarServer(calendar);
    const close = () => process.exit(0);
    process.on('SIGTERM', close); process.on('SIGINT', close); process.stdin.on('end', close);
    await server.connect(new StdioServerTransport());
}
if (require.main === module) run().catch(() => { process.stderr.write('Read-only calendar bridge failed\n'); process.exitCode = 1; });
module.exports = { createCalendarServer, containerRefusal };
