/** Read-only BTCPay/LNbits tools for local voice mode (Ollama function format). Opt-in via PAYMENTS_CONFIG_PATH. */
const { createPayments, createPaymentsHost, loadConfig } = require('../unmute-service/payments-core.cjs');

/**
 * Returns null unless PAYMENTS_CONFIG_PATH is configured, so existing tool lists stay unchanged.
 * The same kit tool host as the Unmute bridge (it serves the 'private' tools; this is local voice on
 * the owner's own machine). fetchImpl and lookup are unit-test seams (kit.transportFor drops them outside tests).
 */
function createPaymentsSkill({ config, logger, fetchImpl, lookup } = {}) {
    const file = config?.('PAYMENTS_CONFIG_PATH');
    if (!file) return null;
    // Re-read the small private file each call so credential changes apply without a restart.
    const host = createPaymentsHost(createPayments({ config: () => loadConfig(file), logger, fetchImpl, lookup }));
    return { tools: host.localTools, handles: host.handles, call: host.call };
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

module.exports = { createPaymentsSkill, requiresPayments, claimsPayments };
