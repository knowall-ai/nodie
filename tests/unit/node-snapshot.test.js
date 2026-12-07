const test = require('node:test');
const assert = require('node:assert/strict');
const { nodeSnapshot } = require('../../lib/node-snapshot');
test('node queries use fixed readonly commands, omit identities and distinguish active balances', async () => {
    const calls = [];
    const run = async (file, args, options) => {
        calls.push({ file, args, options });
        const method = args.at(-1);
        const channel = { capacity: '100', local_balance: '60', remote_balance: '35', local_chan_reserve_sat: '2', remote_chan_reserve_sat: '2', unsettled_balance: '0', remote_pubkey: 'PRIVATE-IDENTITY' };
        return { stdout: JSON.stringify(method === 'getnetworkinfo' ? { subversion: '/Satoshi:31.1.0/' } : method === 'getinfo' ? { version: '0.21.3', num_pending_channels: 1 } : { channels: [{ ...channel, active: true }, { ...channel, active: false }] }) };
    };
    const result = await nodeSnapshot({ run });
    assert.equal(result.lightning.openChannels, 2); assert.equal(result.lightning.activeChannels, 1);
    assert.equal(result.lightning.inactiveChannels, 1); assert.equal(result.lightning.pendingChannels, 1);
    // No amounts at all: balances are only for lightning_summary, which checks who is asking.
    for (const key of ['totals', 'activeTotals', 'channels']) assert.equal(result.lightning[key], undefined, key);
    assert.doesNotMatch(JSON.stringify(result), /"(?:60|35|100|120|70|200)"|:(?:60|35|100|120|70|200)[,}]/);
    assert.ok(!JSON.stringify(result).includes('PRIVATE-IDENTITY'));
    assert.equal(calls.length, 3);
    for (const call of calls) { assert.equal(call.file, 'docker'); assert.equal(call.options.timeout, 5000); assert.ok(!call.args.join(' ').includes('closeallchannels')); if (call.args.includes('lncli')) assert.ok(call.args.some(a => a.endsWith('/readonly.macaroon'))); }
});
test('node failure is unavailable, never a fabricated zero or leaked raw error', async () => {
    const result = await nodeSnapshot({ run: async () => { throw new Error('secret'); } });
    assert.deepEqual(result.bitcoin, { state: 'unavailable' }); assert.deepEqual(result.lightning, { state: 'unavailable' });
    assert.ok(!JSON.stringify(result).includes('secret'));
});
test('malformed node metrics cannot masquerade as checked zero balances', async () => {
    for (const invalid of ['', ' ', true, null, '0x10', '1.5', -1, 2_100_000_000_000_001, Number.MAX_SAFE_INTEGER + 1]) {
        const result = await nodeSnapshot({ run: async (_file, args) => ({ stdout: JSON.stringify(args.at(-1) === 'getnetworkinfo' ? { subversion: '31.1' } : args.at(-1) === 'getinfo' ? { version: '0.21.3', num_pending_channels: invalid } : { channels: [] }) }) });
        assert.equal(result.lightning.state, 'unavailable', String(invalid));
    }
});
test('node metric follow-ups require fresh data, ordinary conversation does not', () => {
    const { requiresNodeSnapshot } = require('../../lib/node-snapshot');
    assert.equal(requiresNodeSnapshot('How many are active?', [{ role: 'user', content: 'How many channels?' }]), true);
    assert.equal(requiresNodeSnapshot('Hello'), false);
});

test('the published status keeps counts and sync but drops every amount, whoever wrote the file', async () => {
    const { localNodeStatus, publicNodeStatus } = require('../../lib/node-snapshot');
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-node-'));
    const file = path.join(dir, 'node-status.json');
    const old = { checkedAt: new Date().toISOString(), scope: 'x', bitcoin: { state: 'checked', version: '/Satoshi:31.1.0/', balance: 777001 }, lightning: { state: 'checked', implementation: 'LND', version: '0.21.3', openChannels: 3, activeChannels: 2, pendingChannels: 0, syncedToChain: true, totals: { localBalanceSats: 123456789 }, activeTotals: { capacitySats: 987654321 }, channels: [{ capacitySats: 55555 }] } };
    fs.writeFileSync(file, JSON.stringify(old), { mode: 0o600 });
    try {
        const status = await localNodeStatus({ file });
        assert.deepEqual(status.lightning, { state: 'checked', implementation: 'LND', version: '0.21.3', openChannels: 3, activeChannels: 2, pendingChannels: 0, syncedToChain: true });
        assert.deepEqual(status.bitcoin, { state: 'checked', version: '/Satoshi:31.1.0/' });
        assert.doesNotMatch(JSON.stringify(status), /123456789|987654321|55555|777001/);
        assert.deepEqual(publicNodeStatus({ checkedAt: 'x', lightning: 'nonsense' }).lightning, { state: 'unavailable' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
