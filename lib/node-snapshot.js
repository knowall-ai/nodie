const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const runFile = promisify(execFile);
const path = require('node:path');
const { EVENTS_DIR, readStatusFile } = require('./status-file');
const NODE_STATUS_FILE = path.join(EVENTS_DIR, 'node-status.json');
const MAX_SATS = 21_000_000 * 100_000_000;
const integer = (value, cap = MAX_SATS) => {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value))) throw new Error('Invalid node metric');
    const n = typeof value === 'number' ? value : Number.parseInt(value, 10);
    if (!Number.isSafeInteger(n) || n < 0 || n > cap) throw new Error('Invalid node metric');
    return n;
};
function requiresNodeSnapshot(text, history = []) {
    const topic = /\b(bitcoin|core|lightning|lnd|channels?|liquidity|sats?|satoshis)\b/i;
    if (topic.test(text)) return true;
    const previousUser = history.filter(m => m.role === 'user').at(-1)?.content || '';
    return topic.test(previousUser) && /\b(how many|how much|active|inactive|pending|balance|version|capacity|inbound|outbound|available|running)\b/i.test(text);
}
const version = value => { if (typeof value !== 'string' || value.length > 100) throw new Error('Invalid version'); return value; };
/**
 * clients (optional, from Settings → Connections, lib/node-connections.js): { bitcoin(), lnd() }
 * returning a read-only client or null. A saved connection is used instead of `docker exec`.
 */
async function nodeSnapshot({ run = runFile, signal, clients = {} } = {}) {
    // Fixed commands only. User/model text never supplies a command or argument.
    const json = async args => JSON.parse((await run('docker', ['exec', ...args], { timeout: 5000, maxBuffer: 2 * 1024 * 1024, signal })).stdout);
    const bitcoinClient = clients.bitcoin?.(), lndClient = clients.lnd?.();
    // The REST replies use the same field names as lncli's JSON.
    const lnd = method => lndClient ? lndClient.get(method === 'getinfo' ? '/v1/getinfo' : '/v1/channels') : json(['lnd', 'lncli', '--macaroonpath=/root/.lnd/data/chain/bitcoin/mainnet/readonly.macaroon', method]);
    const [bitcoin, lightning] = await Promise.allSettled([
        (bitcoinClient ? bitcoinClient.call('getnetworkinfo') : json(['bitcoind', 'bitcoin-cli', 'getnetworkinfo'])).then(info => ({ state: 'checked', version: version(info.subversion) })),
        Promise.all([lnd('getinfo'), lnd('listchannels')]).then(([info, result]) => {
            if (!Array.isArray(result.channels)) throw new Error('Invalid channels');
            // Amounts are validated (a malformed reply is unavailable, never zero) but not kept: this
            // snapshot reaches the voice service and the TV with no check on who is asking. Balances
            // and payments come only from lightning_summary, which has that check (docs/LIGHTNING.adoc).
            const channels = result.channels.map(c => { for (const key of ['capacity', 'local_balance', 'remote_balance']) integer(c[key]); return { active: c.active === true }; });
            const active = channels.filter(c => c.active).length;
            return { state: 'checked', implementation: 'LND', version: version(info.version), openChannels: channels.length, activeChannels: active, inactiveChannels: channels.length - active, pendingChannels: integer(info.num_pending_channels, 1_000_000), ...(typeof info.synced_to_chain === 'boolean' ? { syncedToChain: info.synced_to_chain } : {}), ...(typeof info.synced_to_graph === 'boolean' ? { syncedToGraph: info.synced_to_graph } : {}), note: 'Counts and sync only. Balances, capacity and payments are not in this status: for those use lightning_summary where it is offered; it may decline to share them.' };
        })
    ]);
    const result = r => r.status === 'fulfilled' ? r.value : { state: 'unavailable' };
    return { checkedAt: new Date().toISOString(), scope: 'Local bitcoind and lnd (containers, or read-only connections set up in Settings); no payment or channel mutation access', bitcoin: result(bitcoin), lightning: result(lightning) };
}
/**
 * Only the public node status: versions, channel counts and sync, never an amount. A published file
 * may come from a host service outside Nodie, so whatever it holds is reduced to these fields.
 */
const LIGHTNING_PUBLIC = ['state', 'implementation', 'version', 'openChannels', 'activeChannels', 'inactiveChannels', 'pendingChannels', 'syncedToChain', 'syncedToGraph', 'note'];
const BITCOIN_PUBLIC = ['state', 'version'];
const pick = (value, keys) => value && typeof value === 'object' ? Object.fromEntries(keys.filter(key => Object.hasOwn(value, key) && ['string', 'number', 'boolean'].includes(typeof value[key])).map(key => [key, value[key]])) : { state: 'unavailable' };
function publicNodeStatus(data) {
    if (!data || typeof data !== 'object') return data;
    return { ...(typeof data.checkedAt === 'string' ? { checkedAt: data.checkedAt } : {}), ...(typeof data.scope === 'string' ? { scope: data.scope } : {}), bitcoin: pick(data.bitcoin, BITCOIN_PUBLIC), lightning: pick(data.lightning, LIGHTNING_PUBLIC) };
}
// Prefer the fresh published file (root host service on the TV, or our own publisher), else query Docker directly.
async function localNodeStatus({ file = NODE_STATUS_FILE, run, signal, now } = {}) {
    const published = await readStatusFile(file, { maxAgeMs: 60000, now });
    if (published && (published.bitcoin?.state === 'checked' || published.lightning?.state === 'checked')) return publicNodeStatus(published);
    return publicNodeStatus(await nodeSnapshot({ run, signal }));
}
const nodeTool = { type: 'function', function: { name: 'get_node_status', description: 'Look up current local Bitcoin Core version and LND version, open/active/inactive/pending channel counts and sync status (no balances). Read-only. Use for live node questions and follow-ups; unavailable data must not be guessed.', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } };
module.exports = { NODE_STATUS_FILE, localNodeStatus, nodeSnapshot, nodeTool, requiresNodeSnapshot, publicNodeStatus };
