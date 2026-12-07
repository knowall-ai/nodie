/** Read-only BTCPay/LNbits MCP stdio bridge for the Unmute backend. Credentials arrive only via the generated private MCP config env. */
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { createPayments, configFromEnv, TOOLS } = require('./payments-core.cjs');

/** Build the MCP handler around an injectable payments client for transport-level tests. */
function createPaymentsServer(payments) {
    const server = new Server({ name: 'nodie-payments-readonly', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        const result = await payments.call(request.params.name, request.params.arguments ?? {});
        return { ...(result.status === 'invalid' ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
    return server;
}

async function run() {
    let loaded, failure;
    try { loaded = configFromEnv(); } catch (error) { failure = error; }
    delete process.env.PAYMENTS_CONFIG;
    // A bad config yields a spoken "not set up" instead of a crashed bridge.
    const payments = createPayments({ config: () => { if (failure) throw failure; return loaded; } });
    const server = createPaymentsServer(payments);
    const close = () => process.exit(0);
    process.on('SIGTERM', close); process.on('SIGINT', close); process.stdin.on('end', close);
    await server.connect(new StdioServerTransport());
}
if (require.main === module) run().catch(() => { process.stderr.write('Read-only payments bridge failed\n'); process.exitCode = 1; });
module.exports = { createPaymentsServer };
