/** Read-only Jellyfin MCP stdio bridge for the Unmute backend. Credentials arrive only via the generated private MCP config env. */
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { createJellyfin, configFromEnv, TOOLS } = require('./jellyfin-core.cjs');

/** Build the MCP handler around an injectable Jellyfin client for transport-level tests. */
function createJellyfinServer(jellyfin) {
    const server = new Server({ name: 'nodie-jellyfin-readonly', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        const result = await jellyfin.call(request.params.name, request.params.arguments ?? {});
        return { ...(result.status === 'invalid' ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
    return server;
}

async function run() {
    let cached;
    // Validate lazily so a bad config yields a spoken "not set up" instead of a crashed bridge.
    const jellyfin = createJellyfin({ config: () => cached || (cached = configFromEnv()) });
    const server = createJellyfinServer(jellyfin);
    const close = () => process.exit(0);
    process.on('SIGTERM', close); process.on('SIGINT', close); process.stdin.on('end', close);
    await server.connect(new StdioServerTransport());
}
if (require.main === module) run().catch(() => { process.stderr.write('Read-only Jellyfin bridge failed\n'); process.exitCode = 1; });
module.exports = { createJellyfinServer };
