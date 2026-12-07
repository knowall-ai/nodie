/** Read-only Frigate MCP stdio bridge for the Unmute backend: counts and times of door events, never images. Config arrives only via the generated private MCP config env. */
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { createFrigate, configFromEnv, TOOLS } = require('./frigate-core.cjs');

/** Build the MCP handler around an injectable Frigate client for transport-level tests. */
function createFrigateServer(frigate) {
    const server = new Server({ name: 'nodie-frigate-readonly', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        const result = await frigate.call(request.params.name, request.params.arguments ?? {});
        return { ...(result.status === 'invalid' ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
    return server;
}

async function run() {
    let cached;
    // Validate lazily so a bad config yields a spoken "not set up" instead of a crashed bridge.
    // prepare-frigate.cjs checked the address on the host; every request here is checked again and
    // pinned to private addresses. FRIGATE_TRUSTED_HOST is the Docker host gateway name it wrote.
    const trusted = /^[a-z0-9.-]{1,253}$/i.test(process.env.FRIGATE_TRUSTED_HOST || '') ? [process.env.FRIGATE_TRUSTED_HOST.toLowerCase()] : [];
    const allowRemote = process.env.FRIGATE_ALLOW_REMOTE === '1';
    const frigate = createFrigate({ config: () => cached || (cached = configFromEnv()), trustedHosts: trusted, allowRemote: () => allowRemote });
    const server = createFrigateServer(frigate);
    const close = () => process.exit(0);
    process.on('SIGTERM', close); process.on('SIGINT', close); process.stdin.on('end', close);
    await server.connect(new StdioServerTransport());
}
if (require.main === module) run().catch(() => { process.stderr.write('Read-only Frigate bridge failed\n'); process.exitCode = 1; });
module.exports = { createFrigateServer };
