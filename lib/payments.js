/** Read-only BTCPay/LNbits tools for local voice mode (Ollama function format). Opt-in via PAYMENTS_CONFIG_PATH. */
const { createPayments, loadConfig, CONNECTION } = require('../unmute-service/payments-core.cjs');

/** Returns null unless PAYMENTS_CONFIG_PATH is configured, so existing tool lists stay unchanged. */
// Requests go through the core's pinned node:http(s) transport; transport and lookup are injectable for tests only.
function createPaymentsSkill({ config, transport, lookup } = {}) {
    const file = config?.('PAYMENTS_CONFIG_PATH');
    if (!file) return null;
    // Re-read the small private file each call so credential changes apply without a restart.
    const client = createPayments({ config: () => loadConfig(file), ...(transport ? { transport } : {}), ...(lookup ? { lookup } : {}) });
    return {
        tools: client.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
        handles: client.handles,
        call: client.call,
        probe: client.probe
    };
}

// A clear payments question in the current words. Claims the turn (no node snapshot is forced).
const CLAIMS = /\b(btc ?pay(?: server)?|ln ?bits|invoices?|takings|(?:came|come|coming) in|money in|got paid|been paid|paid (?:yet|up)|(?:was|is|has|did) (?:it|that|this|the \w+) (?:been )?paid|payments? (?:in|received|came|today|this week|this month|yesterday)|(?:sats|bitcoin|lightning) (?:received|in today|came in)|received (?:today|yesterday|this week|this month)|wallet(?: balance)?|tips? (?:today|this week|in))\b/i;
// Short follow-ups ("and yesterday?", "in pounds?") to a recent payments question.
const FOLLOW_UP = /\b(how much|how many|what about|and|yesterday|today|this week|this month|last week|pounds?|gbp|sats|balance|paid|that one|the other|the last|latest|lnbits|btcpay)\b/i;
const FOLLOW_UP_MS = 2 * 60 * 1000;
function requiresPayments(text, history = [], now = Date.now()) {
    if (CLAIMS.test(text)) return true;
    if (text.length >= 80 || !FOLLOW_UP.test(text)) return false;
    const last = history.filter(m => m.role === 'user' && typeof m.content === 'string').at(-1);
    if (!last || (last.at && now - Date.parse(last.at) > FOLLOW_UP_MS)) return false;
    return CLAIMS.test(last.content);
}
const claimsPayments = text => CLAIMS.test(text);

/** The lookup a clear payments question implies, fetched up front so the small model cannot decline to check. */
function paymentsRequest(text) {
    if (!CLAIMS.test(text)) return null;
    const source = /\bbtc ?pay\b/i.test(text) ? 'btcpay' : /\bln ?bits\b/i.test(text) ? 'lnbits' : undefined;
    const withSource = args => source ? { ...args, source } : args;
    if (/\b(invoices?|paid)\b/i.test(text)) return { name: 'invoice_status', arguments: withSource({}) };
    if (/\b(came in|come in|coming in|takings|received|money in|tips?|payments?)\b/i.test(text)) {
        const period = /\byesterday\b/i.test(text) ? 'yesterday' : /\b(last (?:7|seven) days|past week)\b/i.test(text) ? 'last_7_days' : /\b(this week|week)\b/i.test(text) ? 'this_week' : /\b(this month|month)\b/i.test(text) ? 'this_month' : 'today';
        return { name: 'payments_received', arguments: withSource({ period }) };
    }
    if (/\b(wallet|balance)\b/i.test(text)) return { name: 'wallet_balance', arguments: withSource({}) };
    return null;
}

module.exports = { createPaymentsSkill, requiresPayments, claimsPayments, paymentsRequest, CONNECTION };
