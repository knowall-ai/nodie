/** Read-only BTCPay/LNbits MCP stdio bridge for the Unmute backend. Credentials arrive only via the generated private MCP config env. */
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { createPayments, configFromEnv, TOOLS } = require('./payments-core.cjs');

const { currentTurn } = require('./turn-intent.cjs');

// Her name, as the audio gate hears it (lib/audio-gate.js, mounted by compose.payments.yml). Loaded on
// first use; if it is missing, nobody counts as addressed, which only withholds more.
function saysName(text) {
    try { return require('../lib/audio-gate.js').addressed(text); } catch { return false; }
}

/**
 * Build the MCP handler around an injectable payments client for transport-level tests.
 * Every call needs a fresh genuine user turn (NODIE_HA_TURN, published by home_assistant_context.py
 * from chat history, never by the model): a tool call without one returns nothing. Whether that turn
 * used her name is what speakAmounts "named" checks; speaker recognition is not available here.
 */
function createPaymentsServer(payments, { env = process.env, now = () => Date.now() } = {}) {
    const server = new Server({ name: 'nodie-payments-readonly', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        const turn = currentTurn(env, now());
        if (!turn) return { content: [{ type: 'text', text: JSON.stringify({ source: 'payments', status: 'unavailable', reason: 'There is no current spoken question to answer.', note: 'Do not guess amounts, balances or whether anything was paid.' }) }] };
        const result = await payments.call(request.params.name, request.params.arguments ?? {}, { addressed: saysName(turn.utterance) });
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
