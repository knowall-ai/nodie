/**
 * Read-only BTCPay/LNbits MCP stdio bridge for the Unmute backend, built on the integration kit.
 * Credentials arrive only via the generated private MCP config env and are removed once read.
 * Every call needs a fresh genuine user turn (sent with each tool call as params._meta.nodieTurn, published by home_assistant_context.py
 * from chat history, never by the model): without one, nothing is fetched. Whether that turn used
 * her name is what the optional speakAmounts "named" setting checks.
 */
const kit = require('./kit/index.cjs');
const { createPayments, createPaymentsHost, configFromEnv } = require('./payments-core.cjs');

/** Build the MCP server around an injectable client; turn() supplies the authorising turn. */
function createPaymentsServer(payments, { turn = request => kit.requestTurn(request) } = {}) {
    return kit.createMcpServer(createPaymentsHost(payments), { name: 'nodie-payments-readonly', turn });
}

async function run() {
    // Read the configuration before PAYMENTS_* is removed, so child processes never inherit the keys.
    let loaded, failure;
    try { loaded = configFromEnv(); } catch (error) { failure = error; }
    // A bad config yields a spoken "not set up" instead of a crashed bridge.
    const payments = createPayments({ config: () => { if (failure) throw failure; return loaded; } });
    await kit.serveStdio(createPaymentsServer(payments), { label: 'Read-only payments bridge' });
}
if (require.main === module) run();
module.exports = { createPaymentsServer };
