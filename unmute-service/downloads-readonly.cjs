/** Read-only download-progress MCP stdio bridge for the Unmute backend. Credentials arrive only via the generated private MCP config env. */
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { createDownloads, configFromEnv, allowRemoteFromEnv, TOOLS } = require('./downloads-core.cjs');

/** Build the MCP handler around an injectable client for transport-level tests. */
function createDownloadsServer(downloads) {
    const server = new Server({ name: 'nodie-downloads-readonly', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        const result = await downloads.call(request.params.name, request.params.arguments ?? {});
        return { ...(result.status === 'invalid' ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
    return server;
}

async function run() {
    let cached;
    const allowRemote = allowRemoteFromEnv();
    // Take the credentials out of the environment first (so child processes never inherit them),
    // then validate lazily so a bad config yields a spoken "not set up" instead of a crashed bridge.
    const raw = process.env.DOWNLOADS_CONFIG;
    delete process.env.DOWNLOADS_CONFIG;
    const downloads = createDownloads({ config: () => cached || (cached = configFromEnv({ DOWNLOADS_CONFIG: raw })), allowRemote });
    const server = createDownloadsServer(downloads);
    const close = () => process.exit(0);
    process.on('SIGTERM', close); process.on('SIGINT', close); process.stdin.on('end', close);
    await server.connect(new StdioServerTransport());
}
if (require.main === module) run().catch(() => { process.stderr.write('Read-only downloads bridge failed\n'); process.exitCode = 1; });
module.exports = { createDownloadsServer };
