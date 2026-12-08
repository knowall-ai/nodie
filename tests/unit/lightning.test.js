// Lightning node summary (lib/lightning.js) against a fake LND REST server: a real HTTPS server on
// 127.0.0.1 with a throwaway self-signed certificate, so TLS pinning, paging and the read-only
// client are exercised end to end. Skipped where openssl is not available.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const nodes = require('../../lib/node-connections');
const lightning = require('../../lib/lightning');
const { PersonRegistry } = require('../../lib/person-registry');

/* ---- A v2 macaroon whose identifier lists the permissions (as in connection-editing.test.js) ---- */
const varint = n => { const out = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n); return Buffer.from(out); };
const field = (number, bytes) => Buffer.concat([varint((number << 3) | 2), varint(bytes.length), bytes]);
const op = (entity, actions) => field(3, Buffer.concat([field(1, Buffer.from(entity)), ...actions.map(a => field(2, Buffer.from(a)))]));
function macaroon(permissions) {
    const id = Buffer.concat([Buffer.from([3]), field(1, Buffer.alloc(24, 1)), field(2, Buffer.from('0')), ...Object.entries(permissions).map(([entity, actions]) => op(entity, actions))]);
    return Buffer.concat([Buffer.from([2]), varint(1), varint(3), Buffer.from('lnd'), varint(2), varint(id.length), id, Buffer.from([0]), Buffer.from([0]), varint(6), varint(32), Buffer.alloc(32, 7)]);
}
// What `lncli bakemacaroon offchain:read onchain:read info:read invoices:read` grants.
const BAKED = macaroon({ info: ['read'], invoices: ['read'], offchain: ['read'], onchain: ['read'] });
const ADMIN = macaroon({ offchain: ['read', 'write'], onchain: ['read', 'write'], invoices: ['read', 'write'] });

/* ---- Fixed clock: Wednesday 10 June 2026, 12:00 London (11:00 UTC) ---- */
const NOW = Date.UTC(2026, 5, 10, 11, 0, 0);
const TZ = 'Europe/London';
const sec = ms => Math.floor(ms / 1000);
const DAY = 86400000;
const ALIAS = 'private-node-alias', PUBKEY = '02' + 'ab'.repeat(32), HASH = 'cd'.repeat(32), MEMO = 'secret memo text';

/**
 * Payments: 250 succeeded (1,000 sats + 1 sat fee each) spread over the last 250 days, one a day,
 * newest today; plus failed and in-flight ones that must never count. Invoices: settled today,
 * yesterday and in March; one open invoice.
 */
function fixtures() {
    const payments = [];
    for (let i = 0; i < 250; i++) payments.push({ payment_index: String(payments.length + 1), payment_hash: HASH, value_sat: '1000', fee_sat: '1', status: 'SUCCEEDED', creation_time_ns: String(BigInt(NOW - i * DAY - 60000) * 1_000_000n), payment_request: 'lnbc1' + MEMO, htlcs: [{ route: { hops: [{ pub_key: PUBKEY }] } }] });
    payments.push({ payment_index: String(payments.length + 1), payment_hash: HASH, value_sat: '999999', fee_sat: '0', status: 'FAILED', creation_time_ns: String(BigInt(NOW - 60000) * 1_000_000n) });
    payments.push({ payment_index: String(payments.length + 1), payment_hash: HASH, value_sat: '777777', fee_sat: '0', status: 'IN_FLIGHT', creation_time_ns: String(BigInt(NOW - 60000) * 1_000_000n) });
    payments.sort((a, b) => Number(BigInt(a.creation_time_ns) - BigInt(b.creation_time_ns)));
    payments.forEach((p, i) => { p.payment_index = String(i + 1); });
    const invoices = [
        { memo: MEMO, r_hash: HASH, state: 'SETTLED', amt_paid_sat: '5000', creation_date: String(sec(NOW - 2 * 3600000)), settle_date: String(sec(NOW - 3600000)) },
        { memo: MEMO, r_hash: HASH, state: 'SETTLED', amt_paid_sat: '700', creation_date: String(sec(NOW - DAY - 3600000)), settle_date: String(sec(NOW - DAY)) },
        { memo: MEMO, r_hash: HASH, state: 'SETTLED', amt_paid_sat: '300', creation_date: String(sec(Date.UTC(2026, 2, 15))), settle_date: String(sec(Date.UTC(2026, 2, 15, 1))) },
        { memo: MEMO, r_hash: HASH, state: 'OPEN', amt_paid_sat: '0', creation_date: String(sec(NOW - 600000)), settle_date: '0' },
        // Created 90 days ago, paid today: found only by reading the whole history.
        { memo: MEMO, r_hash: HASH, state: 'SETTLED', amt_paid_sat: '40', creation_date: String(sec(NOW - 90 * DAY)), settle_date: String(sec(NOW - 7200000)) },
        // Old history, to page through: 250 invoices settled a year ago.
        ...Array.from({ length: 250 }, (_, i) => ({ memo: MEMO, r_hash: HASH, state: 'SETTLED', amt_paid_sat: '1', creation_date: String(sec(NOW - 400 * DAY + i * 1000)), settle_date: String(sec(NOW - 400 * DAY + i * 1000 + 60)) }))
    ].sort((a, b) => a.creation_date - b.creation_date).map((inv, i) => ({ ...inv, add_index: String(i + 1) }));
    return { payments, invoices };
}
const CHANNELS = {
    channels: [
        { active: true, remote_pubkey: PUBKEY, channel_point: HASH + ':0', capacity: '1000000', local_balance: '600000', remote_balance: '390000' },
        { active: true, remote_pubkey: PUBKEY, channel_point: HASH + ':1', capacity: '2000000', local_balance: '500000', remote_balance: '1490000' },
        { active: false, remote_pubkey: PUBKEY, channel_point: HASH + ':2', capacity: '500000', local_balance: '100000', remote_balance: '395000' }
    ]
};
const PENDING = {
    total_limbo_balance: '250000',
    pending_open_channels: [{ channel: { remote_node_pub: PUBKEY, channel_point: HASH + ':3', capacity: '300000', local_balance: '290000', remote_balance: '0' } }],
    waiting_close_channels: [{ channel: { remote_node_pub: PUBKEY, channel_point: HASH + ':4', capacity: '100000', local_balance: '50000', remote_balance: '50000' } }],
    pending_force_closing_channels: [{ channel: { remote_node_pub: PUBKEY, channel_point: HASH + ':5', capacity: '200000', local_balance: '200000', remote_balance: '0' } }]
};
const INFO = { alias: ALIAS, identity_pubkey: PUBKEY, num_peers: 7, synced_to_chain: true, synced_to_graph: false, block_height: 950000, num_active_channels: 2 };

let tls = null;
try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-lnd-tls-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'tls.cert')], { stdio: 'ignore', timeout: 20000 });
    tls = { dir, key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'tls.cert')) };
} catch { tls = null; }
const skip = tls ? false : 'openssl is not available to make a test certificate';
// Unmute mode's Lightning endpoint is a Unix socket (lib/lightning-endpoint.js), used with the Linux voice service only;
// on Windows a socket path is not a named pipe, so every test that starts the endpoint is skipped there.
const socketSkip = skip || (process.platform === 'win32' ? "Unmute mode's Lightning endpoint is a Unix socket" : false);

/** A fake LND: records every request; honours paging and (optionally) creation_date filters. */
async function fakeLnd({ honourFilters = true } = {}) {
    const { payments, invoices } = fixtures();
    const requests = [];
    const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
        const url = new URL(req.url, 'https://127.0.0.1');
        requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), macaroon: req.headers['grpc-metadata-macaroon'] });
        const send = body => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
        if (req.headers['grpc-metadata-macaroon'] !== BAKED.toString('hex')) { res.writeHead(403); return res.end(); }
        const q = url.searchParams, offset = Number(q.get('index_offset') || 0);
        const page = (items, index, created, max) => {
            const reversed = q.get('reversed') === 'true';
            let list = reversed ? items.filter(item => offset === 0 || Number(item[index]) < offset) : items.filter(item => Number(item[index]) > offset);
            if (honourFilters && q.get('creation_date_start')) list = list.filter(item => created(item) >= Number(q.get('creation_date_start')));
            if (honourFilters && q.get('creation_date_end')) list = list.filter(item => created(item) <= Number(q.get('creation_date_end')));
            list = reversed ? list.slice(-max) : list.slice(0, max);
            return { list, first: list[0]?.[index] || '0', last: list.at(-1)?.[index] || '0' };
        };
        switch (url.pathname) {
            case '/v1/getinfo': return send(INFO);
            case '/v1/channels': return send(CHANNELS);
            case '/v1/channels/pending': return send(PENDING);
            case '/v1/balance/blockchain': return send({ total_balance: '1500000', confirmed_balance: '1400000', unconfirmed_balance: '100000', locked_balance: '0' });
            case '/v1/balance/channels': return send({ balance: '1200000', local_balance: { sat: '1200000', msat: '1200000000' }, remote_balance: { sat: '2275000', msat: '2275000000' }, pending_open_local_balance: { sat: '290000', msat: '290000000' } });
            case '/v1/payments': {
                if (q.get('include_incomplete') !== 'false') return send({ payments: payments.map(p => p), first_index_offset: '1', last_index_offset: String(payments.length) });
                const { list, first, last } = page(payments, 'payment_index', p => Number(BigInt(p.creation_time_ns) / 1_000_000_000n), Number(q.get('max_payments') || 100));
                return send({ payments: list.filter(p => p.status !== 'IN_FLIGHT'), first_index_offset: first, last_index_offset: last });
            }
            case '/v1/invoices': {
                const { list, first, last } = page(invoices, 'add_index', inv => Number(inv.creation_date), Number(q.get('num_max_invoices') || 100));
                return send({ invoices: list, first_index_offset: first, last_index_offset: last });
            }
            default: res.writeHead(404); res.end();
        }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-lnd-files-'));
    fs.writeFileSync(path.join(dir, 'nodie-readonly.macaroon'), BAKED, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'admin.macaroon'), ADMIN, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'tls.cert'), tls.cert);
    const config = { url: `https://127.0.0.1:${server.address().port}`, macaroonPath: path.join(dir, 'nodie-readonly.macaroon'), certificatePath: path.join(dir, 'tls.cert') };
    return { server, requests, dir, config, close: () => { if (server.listening) server.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

const turn = utterance => ({ utterance, previousUser: '', previousAssistant: '', at: NOW / 1000 });
const OWNER = { id: '11111111-1111-4111-8111-111111111111', name: 'Sam', faces: [], voices: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'], memory: null, money: true };
const GUEST = { id: '22222222-2222-4222-8222-222222222222', name: 'Alex', faces: [], voices: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'], memory: null };
function summary(lnd, { people = [OWNER, GUEST], logs = [] } = {}) {
    return lightning.createLightning({ client: signal => nodes.lndClient(lnd.config, { signal }), people: async () => ({ people }), timeZone: () => TZ, now: () => NOW, logger: { write: (level, event, fields) => logs.push({ level, event, fields }) } });
}
const desktop = (utterance = 'How much have I sent?') => ({ turn: turn(utterance), desktop: true });

test('payments: pages through every payment and counts only succeeded ones', { skip }, async () => {
    const lnd = await fakeLnd();
    try {
        const out = await summary(lnd).call('lightning_summary', { topic: 'payments', period: 'all_time' }, desktop());
        assert.equal(out.status, 'ok');
        assert.deepEqual(out.sent, { count: 250, amountSats: 250000, feesSats: 250 });
        assert.deepEqual(out.received, { count: 254, amountSats: 6290 });
        assert.equal(out.incomplete, undefined);
        const pages = lnd.requests.filter(r => r.path === '/v1/payments');
        assert.deepEqual(pages.map(r => r.query.index_offset), ['0', '100', '200']);
        assert.ok(pages.every(r => r.query.include_incomplete === 'false' && r.query.max_payments === '100'));
        assert.ok(pages.every(r => !r.query.creation_date_start), 'all time has no start filter');
        // Invoices: the whole history, newest first, each page continuing below the last one's lowest index.
        const invoicePages = lnd.requests.filter(r => r.path === '/v1/invoices');
        assert.ok(invoicePages.every(r => r.query.reversed === 'true' && !r.query.creation_date_start));
        assert.deepEqual(invoicePages.map(r => r.query.index_offset), ['0', '156', '56']);
    } finally { lnd.close(); }
});

test('payments: periods in the household time zone, filtered here even when the node ignores creation_date', { skip }, async () => {
    for (const honourFilters of [true, false]) {
        const lnd = await fakeLnd({ honourFilters });
        try {
            const ask = period => summary(lnd).call('lightning_summary', { topic: 'payments', period }, desktop());
            const sent = async period => (await ask(period)).sent.count;
            assert.equal(await sent('today'), 1);
            assert.equal(await sent('yesterday'), 1);
            assert.equal(await sent('this_week'), 3, 'Monday to Wednesday');
            assert.equal(await sent('last_week'), 7);
            assert.equal(await sent('last_7_days'), 7);
            assert.equal(await sent('this_month'), 10, '1 to 10 June');
            assert.equal(await sent('last_month'), 31);
            assert.equal(await sent('2026-03'), 31);
            assert.equal(await sent('March 2026'), 31, 'a named month, as spoken');
            assert.equal(await sent('march'), 31, 'the most recent March');
            assert.equal(await sent('september'), 0, 'last September: before the first payment');
            assert.equal(await sent('december'), 31, 'last December');
            assert.equal(await sent('2025'), 250 - 161, '250 days back reaches into 2025');
            const today = await ask('today');
            assert.deepEqual(today.received, { count: 2, amountSats: 5040 }, 'includes the invoice created 90 days ago and paid today');
            assert.deepEqual((await ask('March')).received, { count: 1, amountSats: 300 });
            if (honourFilters) {
                const filtered = lnd.requests.filter(r => r.path === '/v1/payments' && r.query.creation_date_start);
                assert.ok(filtered.length > 0, 'creation_date filters are sent');
            }
            assert.equal((await ask('next tuesday')).status, 'invalid');
            // An old invoice paid in the period is never missed, and the history is read without a creation start.
            assert.ok(lnd.requests.filter(r => r.path === '/v1/invoices').every(r => !r.query.creation_date_start));
        } finally { lnd.close(); }
    }
});

test('channels: counts by state, totals, sync and peers, with no ids, keys or alias', { skip }, async () => {
    const lnd = await fakeLnd();
    try {
        const out = await summary(lnd).call('lightning_summary', { topic: 'channels' }, desktop('How many channels?'));
        assert.equal(out.status, 'ok');
        assert.deepEqual(out.counts, { open: 3, active: 2, inactive: 1, pendingOpen: 1, pendingClose: 1, forceClosing: 1 });
        assert.deepEqual(out.totals, { capacitySats: 3500000, localSats: 1200000, remoteSats: 2275000 });
        assert.deepEqual(out.activeTotals, { capacitySats: 3000000, localSats: 1100000, remoteSats: 1880000 });
        assert.equal(out.limboSats, 250000);
        assert.equal(out.peers, 7);
        assert.deepEqual(out.sync, { chain: true, graph: false, blockHeight: 950000 });
        assert.deepEqual(out.channels.map(c => c.state), ['active', 'active', 'inactive', 'pending-open', 'force-closing', 'pending-close']);
        assert.deepEqual(out.channels[0], { number: 1, state: 'active', capacitySats: 2000000, localSats: 500000, remoteSats: 1490000 });
        const text = JSON.stringify(out);
        for (const secret of [ALIAS, PUBKEY, HASH]) assert.ok(!text.includes(secret));
    } finally { lnd.close(); }
});

test('balance: on-chain confirmed and unconfirmed, and channel balances', { skip }, async () => {
    const lnd = await fakeLnd();
    try {
        const out = await summary(lnd).call('lightning_summary', { topic: 'balance' }, desktop('On-chain balance?'));
        assert.deepEqual(out.onChain, { confirmedSats: 1400000, unconfirmedSats: 100000, totalSats: 1500000, lockedSats: 0 });
        assert.deepEqual(out.lightning, { localSats: 1200000, remoteSats: 2275000, pendingOpenLocalSats: 290000 });
    } finally { lnd.close(); }
});

test('read-only: every request is a GET, and the client cannot express anything else', { skip }, async () => {
    const lnd = await fakeLnd();
    try {
        const s = summary(lnd);
        for (const topic of lightning.TOPICS) assert.equal((await s.call('lightning_summary', { topic }, desktop())).status, 'ok');
        assert.ok(lnd.requests.length > 5);
        assert.deepEqual([...new Set(lnd.requests.map(r => r.method))], ['GET']);
        assert.ok(lnd.requests.every(r => nodes.READ_PATHS.includes(r.path)));
        // The client is one frozen function of (path, query): no method, body or header can be passed.
        const client = nodes.lndClient(lnd.config);
        assert.deepEqual(Object.keys(client), ['get']);
        assert.ok(Object.isFrozen(client));
        assert.equal(client.get.length, 2);
        for (const pathName of ['/v1/channels/open', '/v1/channels/transactions', '/v2/router/send', '/v1/invoices/subscribe', '/v1/channels/abandon/x', '/v1/newaddress', '/v1/transactions', '/v1/payments/x']) await assert.rejects(client.get(pathName), /not-allowed/);
        await assert.rejects(client.get('/v1/getinfo', { method: 'POST' }), /not-allowed/);
        const before = lnd.requests.length;
        await client.get('/v1/getinfo', undefined, { method: 'DELETE' });
        assert.equal(lnd.requests.at(-1).method, 'GET', 'extra arguments are ignored');
        assert.equal(lnd.requests.length, before + 1);
        // No path that could change the node is allowed at all, and the only method in the client source is GET.
        for (const p of nodes.READ_PATHS) assert.doesNotMatch(p, /send|pay(?!ments$)|open|close|abandon|sign|new|update|delete|stop|unlock|init|bake|subscribe|connect|fund/i);
        const source = fs.readFileSync(require.resolve('../../lib/node-connections'), 'utf8');
        const lndSource = source.slice(source.indexOf('function lndClient('), source.indexOf('function credentials('));
        assert.deepEqual([...lndSource.matchAll(/method: '(\w+)'/g)].map(m => m[1]), ['GET']);
    } finally { lnd.close(); }
});

test('the macaroon and certificate come from the files at call time; a writing macaroon or wrong certificate is refused', { skip }, async () => {
    const lnd = await fakeLnd();
    try {
        const ok = await summary(lnd).call('lightning_summary', { topic: 'balance' }, desktop());
        assert.equal(ok.status, 'ok');
        assert.ok(lnd.requests.every(r => r.macaroon === BAKED.toString('hex')));
        // Swapped for an admin macaroon on disk: refused before any request, with no restart needed.
        fs.copyFileSync(path.join(lnd.dir, 'admin.macaroon'), lnd.config.macaroonPath);
        const count = lnd.requests.length;
        const admin = await summary(lnd).call('lightning_summary', { topic: 'balance' }, desktop());
        assert.equal(admin.status, 'unavailable');
        assert.match(admin.reason, /more than read/);
        assert.equal(lnd.requests.length, count);
        fs.writeFileSync(lnd.config.macaroonPath, BAKED);
        // A different certificate: the TLS pin fails.
        const other = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-lnd-other-'));
        execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', path.join(other, 'k.pem'), '-out', path.join(other, 'c.pem')], { stdio: 'ignore', timeout: 20000 });
        const wrong = { ...lnd.config, certificatePath: path.join(other, 'c.pem') };
        const out = await lightning.createLightning({ client: () => nodes.lndClient(wrong), people: async () => ({ people: [] }), timeZone: () => TZ, now: () => NOW }).call('lightning_summary', { topic: 'balance' }, desktop());
        assert.equal(out.status, 'unavailable');
        assert.match(out.reason, /certificate/);
        fs.rmSync(other, { recursive: true, force: true });
        const missing = await lightning.createLightning({ client: () => nodes.lndClient({ ...lnd.config, macaroonPath: path.join(lnd.dir, 'gone') }), timeZone: () => TZ, now: () => NOW }).call('lightning_summary', { topic: 'balance' }, desktop());
        assert.match(missing.reason, /macaroon file/);
    } finally { lnd.close(); }
});

test('privacy gate: numbers only on the desktop or when every voice is someone allowed to hear money', { skip }, async () => {
    const lnd = await fakeLnd();
    try {
        const s = summary(lnd);
        const ask = ctx => s.call('lightning_summary', { topic: 'balance' }, { turn: turn('What is my balance?'), ...ctx });
        const refused = [
            {},                                                                  // the TV, nobody recognised
            { recognised: false, voices: [] },
            { recognised: true, voices: [GUEST.voices[0]] },                     // a recognised guest
            { recognised: true, voices: [OWNER.voices[0], GUEST.voices[0]] },    // the owner with a guest
            { recognised: false, voices: [OWNER.voices[0]] },                    // not every voice recognised
            { desktop: 'yes' }, { desktop: 1 }                                    // only a real true counts
        ];
        for (const ctx of refused) {
            const out = await ask(ctx);
            assert.equal(out.status, 'withheld', JSON.stringify(ctx));
            assert.equal(out.say, 'I only share that with Sam.');
            assert.doesNotMatch(JSON.stringify(out), /\d/, 'no numbers at all');
        }
        assert.equal(lnd.requests.length, 0, 'nothing is fetched for a refused question');
        assert.equal((await ask({ recognised: true, voices: [OWNER.voices[0]] })).status, 'ok');
        assert.equal((await ask({ desktop: true })).status, 'ok');
        // Nobody allowed yet: the refusal names "the owner"; the person registry failing refuses too.
        const nobody = await summary(lnd, { people: [GUEST] }).call('lightning_summary', { topic: 'channels' }, { turn: turn('How many channels?'), recognised: true, voices: [GUEST.voices[0]] });
        assert.equal(nobody.say, 'I only share that with the owner.');
        const broken = await lightning.createLightning({ client: () => nodes.lndClient(lnd.config), people: async () => { throw new Error('locked'); }, timeZone: () => TZ, now: () => NOW }).call('lightning_summary', { topic: 'channels' }, { turn: turn('How many channels?'), recognised: true, voices: [OWNER.voices[0]] });
        assert.equal(broken.status, 'withheld');
        // No genuine turn: nothing at all.
        assert.equal((await s.call('lightning_summary', { topic: 'balance' }, { desktop: true })).status, 'unavailable');
    } finally { lnd.close(); }
});

test('logs: fixed codes only, never amounts, counts, names, paths, the macaroon or the alias', { skip }, async () => {
    const lnd = await fakeLnd();
    try {
        const logs = [];
        const s = summary(lnd, { logs });
        for (const topic of lightning.TOPICS) await s.call('lightning_summary', { topic, period: 'all_time' }, desktop());
        await s.call('lightning_summary', { topic: 'balance' }, { turn: turn('balance?') });
        const text = JSON.stringify(logs);
        assert.equal(logs.length, 4);
        assert.deepEqual(logs.map(l => l.fields.outcome), ['ok', 'ok', 'ok', 'withheld']);
        for (const forbidden of ['250000', '1400000', '6000', '1200000', '"count"', '"total"', 'Sam', ALIAS, PUBKEY, BAKED.toString('hex'), lnd.dir, '127.0.0.1', 'tls.cert']) assert.ok(!text.includes(forbidden), forbidden);
        for (const entry of logs) for (const value of Object.values(entry.fields)) assert.match(String(value), /^[a-z_-]+$/);
    } finally { lnd.close(); }
});

test('the kit tool host serves lightning_summary for local voice and checks its arguments', { skip }, async () => {
    const lnd = await fakeLnd();
    try {
        const host = lightning.createLightningHost(summary(lnd));
        assert.deepEqual(host.tools.map(t => t.function.name), ['lightning_summary']);
        assert.ok(host.handles('lightning_summary'));
        const ok = await host.call('lightning_summary', { topic: 'channels' }, desktop());
        assert.match(typeof ok === 'string' ? ok : JSON.stringify(ok), /"active":2/);
        const bad = await host.call('lightning_summary', { topic: 'send', period: 'today' }, desktop());
        assert.match(JSON.stringify(bad), /invalid/);
        const extra = await host.call('lightning_summary', { topic: 'payments', destination: 'x' }, desktop());
        assert.match(JSON.stringify(extra), /invalid/);
    } finally { lnd.close(); }
});

test('the skill exists only once the Lightning node is saved, and reads the saved paths on each call', () => {
    assert.equal(lightning.createLightningSkill({ saved: () => null }), null);
    const skill = lightning.createLightningSkill({ saved: id => id === 'lnd' ? { url: 'https://127.0.0.1:8080', macaroonPath: '/nowhere/x.macaroon', certificatePath: '/nowhere/tls.cert' } : null });
    assert.ok(skill.handles('lightning_summary'));
});

test('routing: node, channel and payments-sent questions are Lightning turns; shop takings are not', () => {
    for (const text of ['How many channels do I have?', 'What is my on-chain balance?', 'How much have I spent this week?', 'Is the lightning node synced?', 'Any inactive channels?', 'How many payments did I make? Payments sent this month', 'What did LND do today?', 'How many payments did I make in March?', 'How much came in on Lightning this month?']) assert.ok(lightning.requiresLightning(text), text);
    for (const text of ['What is the weather?', 'Did that invoice get paid?', 'How much came in today?', 'Play some music']) assert.equal(lightning.requiresLightning(text), false, text);
    const history = [{ role: 'user', content: 'How much have I sent this week?', at: new Date().toISOString() }];
    assert.ok(lightning.requiresLightning('And this month?', history));
    // "Repeat that" after a Lightning question (also after another repeat) offers the tool again.
    for (const text of ['Repeat that', 'Say that again', 'What was that?', 'Sorry, what did you say?', 'Come again?']) {
        assert.ok(lightning.requiresLightning(text, history), text);
        assert.ok(lightning.repeatsLightning(text, history), text);
        assert.ok(lightning.requiresLightning(text, [...history, { role: 'user', content: 'Say that again' }]), `${text} after a repeat`);
    }
    const weather = [{ role: 'user', content: 'What is the weather?' }];
    assert.equal(lightning.requiresLightning('Repeat that', weather), false, 'not after another topic');
    assert.equal(lightning.requiresLightning('Repeat that', [{ ...history[0], at: new Date(Date.now() - 3 * 60 * 1000).toISOString() }]), false, 'not minutes later');
    assert.equal(lightning.repeatsLightning('Play it again', history), false);
    assert.equal(lightning.normalisePeriod('This Week'), 'this_week');
    assert.equal(lightning.normalisePeriod('march 2026'), 'march_2026');
    assert.equal(lightning.normalisePeriod(undefined), 'all_time');
    assert.equal(lightning.normalisePeriod('1 week ago; drop table'), null);
});

test('person links: "Can hear money" is off by default, survives renaming and is refused when malformed', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-people-'));
    try {
        const people = new PersonRegistry(path.join(dir, 'people.json'));
        const voices = [{ id: OWNER.voices[0], name: 'Sam' }];
        const person = await people.save({ id: null, name: 'Sam', faceId: null, voiceId: OWNER.voices[0], memory: null }, { faces: [], voices });
        assert.equal(person.money, undefined);
        assert.equal((await people.setMoney(person.id, true)).money, true);
        await people.save({ id: person.id, name: 'Samuel', faceId: null, voiceId: null, memory: null }, { faces: [], voices });
        assert.equal((await people.read()).people[0].money, true, 'kept through a rename');
        await people.setMoney(person.id, false);
        assert.equal((await people.read()).people[0].money, undefined);
        await assert.rejects(async () => people.setMoney(person.id, 'yes'), /Invalid/);
        await assert.rejects(async () => people.setMoney('not-a-uuid', true), /Invalid/);
        const data = JSON.parse(fs.readFileSync(path.join(dir, 'people.json'), 'utf8'));
        data.people[0].money = 'true';
        fs.writeFileSync(path.join(dir, 'people.json'), JSON.stringify(data));
        await assert.rejects(people.read(), /Invalid person links/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

function localVoiceRig({ skill: realSkill = null } = {}) {
    const { LocalVoice } = require('../../lib/local-voice');
    const values = { LOCAL_STT_URL: 'http://stt', LOCAL_TTS_URL: 'http://tts', OLLAMA_URL: 'http://llm', LOCAL_LLM_MODEL: 'test-model' };
    const config = (key, fallback) => values[key] || fallback;
    const rig = { seen: [], offered: [], sent: [], snapshots: 0, utterance: '', observation: null, toolCall: null };
    const skill = { tools: [{ type: 'function', function: { name: 'lightning_summary', parameters: { type: 'object', properties: {} } } }], handles: name => name === 'lightning_summary', call: async (name, args, ctx) => { rig.seen.push({ desktop: ctx.desktop, voices: ctx.voices, recognised: ctx.recognised }); return { status: 'ok', onChain: { confirmedSats: 1400321 } }; } };
    const wav = Buffer.alloc(44); wav.write('RIFF');
    rig.voice = new LocalVoice({ config, lightning: realSkill || skill, speakerRecognition: { analyse: async () => rig.observation }, nodeSnapshot: async () => { rig.snapshots++; return { lightning: { state: 'checked', version: '0.18.0' } }; }, fetchImpl: async (url, options) => {
        if (url.includes('transcriptions')) return Response.json({ text: rig.utterance });
        if (url.includes('/api/chat')) {
            const body = JSON.parse(options.body);
            rig.sent.push(body.messages);
            if (body.tools) rig.offered.push(body.tools.map(t => t.function.name));
            if (body.messages.at(-1).role === 'tool' || !body.tools || !rig.toolCall) return Response.json({ message: { content: rig.toolCall ? 'You have 1,400,321 sats confirmed.' : 'Here you go.' } });
            return Response.json({ message: { tool_calls: [{ function: rig.toolCall }] } });
        }
        return new Response(wav);
    } });
    return rig;
}
const OWNER_SPEAKING = { state: 'ready', speakers: [{ speaker: 0, id: OWNER.voices[0], name: 'Sam' }], segments: [], transcriptAttribution: 'single-speaker' };
const STRANGER_SPEAKING = { state: 'ready', speakers: [{ speaker: 0, uncertain: true }], segments: [], transcriptAttribution: 'unattributed' };

test('local voice passes who asked (desktop, recognised voices) to the skill and keeps the snapshot out of amount questions', async () => {
    const rig = localVoiceRig();
    rig.observation = OWNER_SPEAKING; rig.utterance = 'Nodie, what is my channel balance?'; rig.toolCall = { name: 'lightning_summary', arguments: { topic: 'balance' } };
    await rig.voice.converse(new Uint8Array(200), { desktop: true });
    await rig.voice.converse(new Uint8Array(200));
    assert.deepEqual(rig.seen, [{ desktop: true, voices: [OWNER.voices[0]], recognised: true }, { desktop: false, voices: [OWNER.voices[0]], recognised: true }]);
    assert.equal(rig.snapshots, 0, 'the node snapshot is not fetched for an amount question');
    assert.ok(rig.offered.every(names => !names.includes('get_node_status')), 'nor offered');
    assert.ok(rig.offered.some(names => names.includes('lightning_summary')));
});

test('local voice: "what version of LND?" still gets the public node status', async () => {
    const rig = localVoiceRig();
    rig.observation = STRANGER_SPEAKING; rig.utterance = 'Nodie, what version of LND is running?';
    await rig.voice.converse(new Uint8Array(200));
    assert.equal(rig.snapshots, 1);
    assert.ok(rig.offered.some(names => names.includes('lightning_summary')), 'the gated tool is offered alongside');
});

test('local voice: an unrecognised "repeat that" never sees the figures given to the owner', async () => {
    const rig = localVoiceRig();
    rig.observation = OWNER_SPEAKING; rig.utterance = 'Nodie, what is my on-chain balance?'; rig.toolCall = { name: 'lightning_summary', arguments: { topic: 'balance' } };
    const first = await rig.voice.converse(new Uint8Array(200));
    assert.match(first.reply, /1,400,321/, 'the owner hears it');
    assert.equal(first.note, lightning.HISTORY_PLACEHOLDER);
    assert.ok(!JSON.stringify(rig.voice.history).includes('1,400,321'), 'history keeps the placeholder');
    rig.observation = STRANGER_SPEAKING; rig.utterance = 'Nodie, repeat that'; rig.toolCall = null; rig.sent.length = 0;
    await rig.voice.converse(new Uint8Array(200));
    const later = JSON.stringify(rig.sent);
    assert.ok(!later.includes('1,400,321') && !later.includes('1400321'), 'no figures in what the model sees');
    assert.ok(later.includes('call lightning_summary again'));
});

for (const [who, observation] of [['the owner', 'owner'], ['a stranger', 'stranger']]) {
    test(`local voice: "say that again" after a Lightning answer offers lightning_summary afresh, and ${who} gets ${observation === 'owner' ? 'the figures' : 'the refusal'}`, async () => {
        const client = { get: async p => p === '/v1/balance/blockchain' ? { confirmed_balance: '1400321', unconfirmed_balance: '0', total_balance: '1400321', locked_balance: '0' } : { local_balance: { sat: '0' }, remote_balance: { sat: '0' } } };
        const real = lightning.createLightningHost(lightning.createLightning({ client: () => client, people: async () => ({ people: [OWNER] }), timeZone: () => 'UTC' }));
        const rig = localVoiceRig({ skill: real });
        rig.observation = OWNER_SPEAKING; rig.utterance = 'Nodie, what is my on-chain balance?'; rig.toolCall = { name: 'lightning_summary', arguments: { topic: 'balance' } };
        await rig.voice.converse(new Uint8Array(200));
        for (const again of ['Nodie, say that again', 'Nodie, what was that?', 'Nodie, repeat that']) {
            rig.observation = observation === 'owner' ? OWNER_SPEAKING : STRANGER_SPEAKING; rig.utterance = again; rig.sent.length = 0; rig.offered.length = 0;
            await rig.voice.converse(new Uint8Array(200));
            assert.ok(rig.offered.length && rig.offered.every(names => names.includes('lightning_summary') && !names.includes('get_node_status')), `${again}: the gated tool, not the node status`);
            const result = rig.sent.flat().filter(m => m.role === 'tool').map(m => m.content).join('\n');
            if (observation === 'owner') assert.match(result, /1400321/, `${again}: the owner hears it again`);
            else { assert.match(result, /I only share that with Sam\./, `${again}: refused`); assert.ok(!/1400321|1,400,321/.test(result)); }
        }
        assert.equal(rig.snapshots, 0);
    });
}

/* ---------- Unmute mode: the bridge asks Nodie over the private socket ---------- */
const { LightningEndpoint } = require('../../lib/lightning-endpoint');
const { askNodie } = require('../../unmute-service/lightning-tool.cjs');
const { createLightningBridgeHost } = require('../../unmute-service/lightning-readonly.cjs');

test('turnAudioVoices: only the question\'s own audio counts: covered, confident, named, and no gaps', () => {
    const sam = { id: OWNER.voices[0], name: 'Sam', uncertain: false }, alex = { id: GUEST.voices[0], name: 'Alex', uncertain: false };
    const obs = (start, end, speakers, age = 1000) => ({ receivedAt: NOW - age, interval: { start, end }, speakers });
    const q = { start: 20, end: 23 };
    const verdict = (observations, gaps = [], audio = q) => lightning.turnAudioVoices({ observations, gaps }, audio, NOW);
    assert.deepEqual(verdict([obs(19, 23, [sam])]), { recognised: true, voices: [OWNER.voices[0]], reason: 'covered' });
    assert.deepEqual(verdict([obs(18, 21, [sam]), obs(21, 24, [sam])]), { recognised: true, voices: [OWNER.voices[0]], reason: 'covered' }, 'two chunks');
    assert.equal(verdict([obs(19, 22.1, [sam])]).recognised, true, '70% is enough');
    assert.equal(verdict([obs(19, 22, [sam])]).reason, 'incomplete', 'two thirds is not');
    assert.deepEqual(verdict([obs(16, 20.5, [sam])]), { recognised: false, voices: [], reason: 'incomplete' }, 'the previous speaker\'s chunk cannot stand in');
    assert.deepEqual(verdict([obs(12, 16, [sam])]), { recognised: false, voices: [], reason: 'incomplete' }, 'nothing of the question analysed');
    assert.equal(verdict([obs(19, 23, [sam])], [{ receivedAt: NOW - 500, interval: { start: 22, end: 24 } }]).reason, 'gap', 'a skipped chunk in the question');
    assert.equal(verdict([obs(19, 23, [sam])], [{ receivedAt: NOW - 500, interval: { start: 10, end: 14 } }]).recognised, true, 'a gap elsewhere does not matter');
    for (const speakers of [[sam, { speaker: 1, uncertain: true }], [{ ...sam, uncertain: true }], [{ id: OWNER.voices[0], name: null }], []])
        assert.equal(verdict([obs(19, 23, speakers)]).reason, 'unrecognised', JSON.stringify(speakers));
    assert.deepEqual(verdict([obs(19, 23, [sam, alex])]).voices, [OWNER.voices[0], GUEST.voices[0]], 'both voices count (the gate then needs both allowed)');
    assert.equal(verdict([obs(19, 23, [sam], 120000)]).reason, 'incomplete', 'old observations are ignored');
    for (const audio of [undefined, null, {}, { start: 5, end: 5 }, { start: -1, end: 2 }, { start: 0, end: 90 }]) assert.equal(lightning.turnAudioVoices({ observations: [obs(19, 23, [sam])], gaps: [] }, audio, NOW).reason, 'no-span', String(JSON.stringify(audio)));
});

/** Unmute, back to back: real LiveSpeakers fed chunks on the STT clock, and the verdict main.js asks for. */
function liveRig() {
    const { LiveSpeakers } = require('../../lib/live-speakers');
    const queue = [];
    const recognition = { analyse: (audio, signal) => { const next = queue.shift(); return typeof next === 'function' ? next(signal) : Promise.resolve(next); } };
    const live = new LiveSpeakers(recognition, { timeoutMs: 400 });
    const chunk = new Uint8Array(200);
    const ready = speakers => ({ state: 'ready', speakers: speakers.map((p, i) => ({ speaker: i, ...p })), segments: [], transcriptAttribution: 'single-speaker' });
    const context = audio => lightning.awaitTurnVoices(() => ({ observations: live.observations, gaps: live.gaps }), audio);
    return { live, queue, chunk, ready, context };
}
const SAM_HEARD = { id: OWNER.voices[0], name: 'Sam', uncertain: false };
const OWNER_Q = { start: 10, end: 12.5 }, GUEST_Q = { start: 13, end: 15.5 };

test('Unmute back to back: the owner\'s own question, fully analysed, gets the figures', { skip: socketSkip }, async () => {
    const lnd = await fakeLnd(), rig = liveRig();
    rig.queue.push(rig.ready([SAM_HEARD]));
    await rig.live.analyse(rig.chunk, { start: 9.5, end: 12.6 });
    const ep = await endpoint(lnd, { context: turn => rig.context(turn.audio) });
    try {
        const out = await askNodie({ dir: ep.dir, args: { topic: 'balance' }, turn: { ...freshTurn('What is my balance?'), audio: OWNER_Q } });
        assert.equal(out.status, 'ok');
        assert.equal(out.onChain.confirmedSats, 1400000);
    } finally { await ep.close(); lnd.close(); }
});

for (const [label, guestChunk] of [
    ['still pending', async rig => { rig.queue.push(() => new Promise(() => {})); void rig.live.analyse(rig.chunk, { start: 12.6, end: 15.6 }); }],
    ['skipped (busy)', async rig => { rig.queue.push(() => new Promise(() => {})); void rig.live.analyse(rig.chunk, { start: 12.6, end: 14 }); await rig.live.analyse(rig.chunk, { start: 14, end: 15.6 }); }],
    ['skipped by the page', async rig => { rig.live.gap({ start: 12.6, end: 15.6 }); }],
    ['failed', async rig => { rig.queue.push(Promise.reject(new Error('diarizer down'))); await rig.live.analyse(rig.chunk, { start: 12.6, end: 15.6 }).catch(() => {}); }],
    ['timed out', async rig => { rig.queue.push(() => new Promise(() => {})); await rig.live.analyse(rig.chunk, { start: 12.6, end: 15.6 }); }],
    ['never sent', async () => {}]
]) {
    test(`Unmute back to back: a guest asking right after the owner, their audio ${label}, is refused`, { skip: socketSkip }, async () => {
        const lnd = await fakeLnd(), rig = liveRig();
        rig.queue.push(rig.ready([SAM_HEARD]));
        await rig.live.analyse(rig.chunk, { start: 9.5, end: 12.6 });        // the owner, recognised moments ago
        await guestChunk(rig);
        let ep;
        try {
            ep = await endpoint(lnd, { context: turn => rig.context(turn.audio) });
            const started = Date.now();
            const out = await askNodie({ dir: ep.dir, args: { topic: 'balance' }, turn: { ...freshTurn('And what is the balance now?'), audio: GUEST_Q } });
            assert.equal(out.status, 'withheld', label);
            assert.equal(out.say, 'I only share that with Sam.');
            assert.doesNotMatch(JSON.stringify(out), /\d/);
            assert.equal(lnd.requests.length, 0);
            assert.ok(Date.now() - started < 4000, 'bounded wait');
        } finally { await ep?.close(); lnd.close(); rig.live.cancel(); }
    });
}

/* ---------- Unmute: amounts are decided only for turns from Nodie's own window's connection ---------- */
const { createWindowToken, createTurnContext } = require('../../lib/lightning-window');

test('window token: fresh per connection, well-formed only, and an older one stops matching', () => {
    const token = createWindowToken();
    assert.equal(token.matches('ab'.repeat(32)), false, 'none issued yet');
    const first = token.issue();
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.equal(token.matches(first), true);
    const second = token.issue();
    assert.notEqual(first, second);
    assert.equal(token.matches(first), false, 'a reconnect rotates it');
    assert.equal(token.matches(second), true);
    for (const bad of [undefined, null, '', second.toUpperCase(), second.slice(1), 42]) assert.equal(token.matches(bad), false, String(bad));
    token.clear();
    assert.equal(token.matches(second), false);
});

/** The endpoint with main.js's context, reached through the real bridge host, as the voice service does. */
async function windowRig({ desktop = true } = {}) {
    const lnd = await fakeLnd(), rig = liveRig(), token = createWindowToken();
    const state = { desktop };
    let ep;
    try { ep = await endpoint(lnd, { context: createTurnContext({ desktopActive: () => state.desktop, token, read: () => ({ observations: rig.live.observations, gaps: rig.live.gaps }) }) }); }
    catch (error) { rig.live.cancel(); throw error; }
    const bridge = createLightningBridgeHost({ ask: request => askNodie({ ...request, dir: ep.dir }) });
    const ask = async turn => JSON.parse(JSON.stringify(await bridge.call('lightning_summary', { topic: 'balance' }, { turn: { ...freshTurn('What is my balance?'), ...turn } })));
    return { lnd, rig, token, state, ep, ask, close: async () => { await ep.close(); lnd.close(); rig.live.cancel(); } };
}
const figures = out => /1400000/.test(JSON.stringify(out));
const refused = out => !figures(out) && /I only share that with Sam/.test(JSON.stringify(out));

test('Unmute: another client on the same voice service (the web page) is refused while the desktop window talks, even at clock times where Nodie\'s own window heard the owner', { skip: socketSkip }, async () => {
    const d = await windowRig();
    try {
        d.token.issue();                                             // her desktop window is connected and talking
        d.rig.queue.push(d.rig.ready([SAM_HEARD]));
        await d.rig.live.analyse(d.rig.chunk, { start: 12.8, end: 15.7 });  // the owner, on her window's audio clock
        for (const turn of [{}, { audio: GUEST_Q }, { window: 'ab'.repeat(32), audio: GUEST_Q }]) assert.ok(refused(await d.ask(turn)), JSON.stringify(turn));
        assert.equal(d.lnd.requests.length, 0);
    } finally { await d.close(); }
});

test('Unmute: her own window\'s turn: the desktop exemption, or the owner\'s recognised voice on the TV; a stale token after a reconnect is refused', { skip: socketSkip }, async () => {
    const d = await windowRig();
    try {
        const first = d.token.issue();
        assert.ok(figures(await d.ask({ window: first })), 'desktop, matching token');
        const second = d.token.issue();                              // reconnected
        assert.ok(refused(await d.ask({ window: first })), 'stale token');
        assert.ok(figures(await d.ask({ window: second })));
        d.state.desktop = false;                                     // the TV layout, or the desktop conversation ended
        assert.ok(refused(await d.ask({ window: second, audio: GUEST_Q })), 'no voice recognised');
        d.rig.queue.push(d.rig.ready([SAM_HEARD]));
        await d.rig.live.analyse(d.rig.chunk, { start: 12.8, end: 15.7 });
        assert.ok(figures(await d.ask({ window: second, audio: GUEST_Q })), 'the owner\'s own voice on her window\'s connection');
        assert.ok(refused(await d.ask({ window: first, audio: GUEST_Q })), 'but not on a replaced connection');
    } finally { await d.close(); }
});

test('Unmute: the window token is never logged', { skip: socketSkip }, async () => {
    const lnd = await fakeLnd(), token = createWindowToken(), logs = [];
    const ep = await endpoint(lnd, { logs, context: createTurnContext({ desktopActive: () => true, token, read: () => ({ observations: [], gaps: [] }) }) });
    try {
        const value = token.issue();
        await askNodie({ dir: ep.dir, args: { topic: 'balance' }, turn: { ...freshTurn('What is my balance?'), window: value } });
        await askNodie({ dir: ep.dir, args: { topic: 'balance' }, turn: { ...freshTurn('What is my balance?'), window: 'ab'.repeat(32) } });
        assert.ok(logs.length > 0);
        assert.ok(!JSON.stringify(logs).includes(value) && !JSON.stringify(logs).includes('ab'.repeat(32)));
    } finally { await ep.close(); lnd.close(); }
});

test('Unmute: a turn with no audio span (an older backend) is never recognised', async () => {
    const rig = liveRig();
    rig.queue.push(rig.ready([SAM_HEARD]));
    await rig.live.analyse(rig.chunk, { start: 9.5, end: 12.6 });
    assert.deepEqual(await rig.context(undefined), { recognised: false, voices: [], reason: 'no-span' });
});

test('awaitTurnVoices waits for the question\'s last chunk, up to 1.5 s, and no longer', async () => {
    let t = 0; const sleep = async ms => { t += ms; };
    const sam = { id: OWNER.voices[0], name: 'Sam', uncertain: false };
    let observations = [];
    const read = () => ({ observations, gaps: [] });
    const late = lightning.awaitTurnVoices(read, { start: 0, end: 2 }, { now: () => NOW + t, sleep: async ms => { await sleep(ms); if (t >= 600) observations = [{ receivedAt: NOW + t, interval: { start: 0, end: 2 }, speakers: [sam] }]; } });
    assert.equal((await late).recognised, true, 'arrived after 0.6 s');
    t = 0; observations = [];
    const never = await lightning.awaitTurnVoices(read, { start: 0, end: 2 }, { now: () => NOW + t, sleep });
    assert.equal(never.reason, 'incomplete'); assert.ok(t >= 1500 && t < 1700, String(t));
});

async function endpoint(lnd, { context = async () => ({}), logs = [], people = [OWNER, GUEST] } = {}) {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-lightning-')), 'run');
    const logger = { write: (level, event, fields) => logs.push({ level, event, fields }) };
    const lightningCore = lightning.createLightning({ client: signal => nodes.lndClient(lnd.config, { signal }), people: async () => ({ people }), timeZone: () => TZ, logger });
    const server = new LightningEndpoint({ dir, lightning: lightningCore, context, logger });
    // An endpoint that cannot start (on Windows a socket path is not a named pipe) must not leave the fake LND's HTTPS
    // server listening: it would keep the whole test run from ending.
    try { await server.start(); }
    catch (error) { lnd.close(); fs.rmSync(path.dirname(dir), { recursive: true, force: true }); throw error; }
    return { dir, server, close: async () => { await server.stop(); fs.rmSync(path.dirname(dir), { recursive: true, force: true }); } };
}
const freshTurn = utterance => ({ utterance, at: Date.now() / 1000 });

test('Unmute: the socket folder and token are private, the token is fresh each start and checked', { skip: socketSkip }, async () => {
    const lnd = await fakeLnd();
    const ep = await endpoint(lnd, { context: async () => ({ recognised: true, voices: [OWNER.voices[0]] }) });
    try {
        assert.equal(fs.statSync(ep.dir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(path.join(ep.dir, 'token')).mode & 0o777, 0o600);
        const token = fs.readFileSync(path.join(ep.dir, 'token'), 'utf8').trim();
        assert.match(token, /^[0-9a-f]{64}$/);
        assert.equal((await askNodie({ dir: ep.dir, args: { topic: 'balance' }, turn: freshTurn('What is my balance?') })).status, 'ok');
        // A wrong token is refused before anything is read.
        fs.writeFileSync(path.join(ep.dir, 'token'), 'ab'.repeat(32));
        const before = lnd.requests.length;
        const refused = await askNodie({ dir: ep.dir, args: { topic: 'balance' }, turn: freshTurn('What is my balance?') });
        assert.equal(refused.status, 'unavailable');
        assert.equal(lnd.requests.length, before);
        // A restart makes a new token, and the bridge picks it up from the file with no change of its own.
        await ep.server.stop(); await ep.server.start();
        const second = fs.readFileSync(path.join(ep.dir, 'token'), 'utf8').trim();
        assert.notEqual(second, token);
        assert.equal((await askNodie({ dir: ep.dir, args: { topic: 'channels' }, turn: freshTurn('How many channels?') })).status, 'ok');
        // Stopped: no socket, no token, and the bridge says so.
        await ep.server.stop();
        assert.ok(!fs.existsSync(path.join(ep.dir, 'token')) && !fs.existsSync(path.join(ep.dir, 'lightning.sock')));
        assert.equal((await askNodie({ dir: ep.dir, args: { topic: 'balance' }, turn: freshTurn('x') })).status, 'unavailable');
    } finally { await ep.close(); lnd.close(); }
});

test('Unmute: amounts only for the recognised owner of the turn; otherwise the refusal, with no fetch', { skip: socketSkip }, async () => {
    const lnd = await fakeLnd();
    let who = {};
    const logs = [];
    const ep = await endpoint(lnd, { context: async turn => { assert.match(turn.utterance, /balance/); return who; }, logs });
    try {
        const ask = () => askNodie({ dir: ep.dir, args: { topic: 'balance' }, turn: freshTurn('What is my balance?') });
        for (const ctx of [{}, { recognised: true, voices: [GUEST.voices[0]] }, { recognised: true, voices: [OWNER.voices[0], GUEST.voices[0]] }, { recognised: false, voices: [OWNER.voices[0]] }]) {
            who = ctx;
            const out = await ask();
            assert.equal(out.status, 'withheld', JSON.stringify(ctx));
            assert.equal(out.say, 'I only share that with Sam.');
            assert.doesNotMatch(JSON.stringify(out), /\d/);
        }
        assert.equal(lnd.requests.length, 0, 'nothing fetched for a refused question');
        who = { recognised: true, voices: [OWNER.voices[0]] };
        const ok = await ask();
        assert.equal(ok.status, 'ok');
        assert.equal(ok.onChain.confirmedSats, 1400000);
        who = { desktop: true };
        assert.equal((await ask()).status, 'ok', 'her own desktop window');
        // A stale or missing turn never reaches the speaker check or the node.
        who = { recognised: true, voices: [OWNER.voices[0]] };
        const count = lnd.requests.length;
        assert.equal((await askNodie({ dir: ep.dir, args: { topic: 'balance' }, turn: { utterance: 'What is my balance?', at: Date.now() / 1000 - 120 } })).status, 'unavailable');
        assert.equal((await askNodie({ dir: ep.dir, args: { topic: 'balance' } })).status, 'unavailable');
        assert.equal(lnd.requests.length, count);
        const token = fs.readFileSync(path.join(ep.dir, 'token'), 'utf8').trim();
        const text = JSON.stringify(logs);
        for (const secret of [token, '1400000', 'Sam', ep.dir]) assert.ok(!text.includes(secret), secret);
    } finally { await ep.close(); lnd.close(); }
});

test('Unmute bridge: forwards only the arguments and the genuine turn, wraps the answer, and needs a turn', async () => {
    const asked = [];
    const host = createLightningBridgeHost({ ask: async request => { asked.push(request); return { status: 'withheld', say: 'I only share that with Sam.' }; } });
    assert.deepEqual(host.tools.map(t => t.name), ['lightning_summary']);
    const out = await host.call('lightning_summary', { topic: 'balance' }, { turn: { utterance: 'What is my balance?', at: 1781089200, previousUser: 'secret earlier turn', audio: { start: 3.5, end: 5, extra: 'x' }, window: 'ef'.repeat(32) } });
    assert.match(JSON.stringify(out), /I only share that with Sam/);
    assert.deepEqual(asked[0].args, { topic: 'balance' });
    assert.deepEqual(asked[0].turn, { utterance: 'What is my balance?', at: 1781089200, audio: { start: 3.5, end: 5 }, window: 'ef'.repeat(32) }, 'the question\'s audio span, numbers only');
    assert.match(JSON.stringify(await host.call('lightning_summary', { topic: 'balance' }, {})), /no current spoken question/);
    assert.equal(asked.length, 1);
});

test('Unmute bridge entry: no credentials in mcp.json, and the overlay mounts the socket folder read-only', () => {
    const lnd = require('../../unmute-service/connections/lnd.cjs');
    const entry = lnd.bridge.serverEntry({ url: 'https://127.0.0.1:8080', macaroonPath: '/x/m', certificatePath: '/x/c' });
    assert.deepEqual(entry, { command: 'node', args: ['/app/nodie/lightning-readonly.cjs'], env: {} });
    assert.equal(lnd.bridge.prepare(() => null), null);
    assert.deepEqual(lnd.bridge.prepare(key => key === 'NODIE_LIGHTNING_DIR' ? '/home/x/.config/nodie/lightning' : null), entry);
    const compose = fs.readFileSync(path.join(__dirname, '../../unmute-service/compose.lightning.yml'), 'utf8');
    assert.match(compose, /target: \/app\/nodie-lightning\s+read_only: true/);
    assert.match(compose, /lightning-tool\.cjs:\/app\/nodie\/lightning-tool\.cjs:ro/);
});

test('capped paging says the totals are a minimum ("at least")', { skip }, async () => {
    const lnd = await fakeLnd();
    try {
        const capped = lightning.createLightning({ client: () => nodes.lndClient(lnd.config), timeZone: () => TZ, now: () => NOW, maxPages: 1 });
        const out = await capped.call('lightning_summary', { topic: 'payments' }, desktop());
        assert.equal(out.incomplete, true);
        assert.match(out.note, /at least/);
        assert.equal(out.received.count, 99, 'only the newest page of invoices (100, one open) was read');
        const full = await summary(lnd).call('lightning_summary', { topic: 'payments' }, desktop());
        assert.equal(full.incomplete, undefined);
    } finally { lnd.close(); }
});

test('Unmute: an endpoint that never started removes nothing (another instance owns the socket, or a stop before start)', { skip: socketSkip }, async () => {
    const lnd = await fakeLnd();
    const owner = await endpoint(lnd, { context: async () => ({ desktop: true }) });
    try {
        const tokenFile = path.join(owner.dir, 'token'), socket = path.join(owner.dir, 'lightning.sock');
        const token = fs.readFileSync(tokenFile, 'utf8');
        const ino = fs.statSync(socket).ino;
        const core = lightning.createLightning({ client: () => nodes.lndClient(lnd.config), timeZone: () => TZ });
        // A second instance on the same folder: its start is refused, and neither its failed start nor its stop touches the files.
        const second = new LightningEndpoint({ dir: owner.dir, lightning: core, context: async () => ({}) });
        await assert.rejects(second.start(), /already in use/);
        await second.stop();
        // Local voice reconciling: a stop on an endpoint that was never started.
        await new LightningEndpoint({ dir: owner.dir, lightning: core, context: async () => ({}) }).stop();
        assert.equal(fs.readFileSync(tokenFile, 'utf8'), token, 'token kept');
        assert.equal(fs.statSync(socket).ino, ino, 'socket kept');
        assert.equal((await askNodie({ dir: owner.dir, args: { topic: 'balance' }, turn: freshTurn('What is my balance?') })).status, 'ok', 'the running instance still answers');
        // The owner's own stop leaves a token that is no longer its own (a newer instance wrote one) in place.
        fs.writeFileSync(tokenFile, 'cd'.repeat(32) + '\n');
        await owner.server.stop();
        assert.equal(fs.readFileSync(tokenFile, 'utf8').trim(), 'cd'.repeat(32));
        assert.ok(!fs.existsSync(socket), 'its own socket is removed');
    } finally { await owner.close(); lnd.close(); }
});

/* ---------- Unmute's saved transcript (conversations/local.json) ---------- */
const { createTranscriptRedactor, WINDOW_MS } = require('../../lib/lightning-transcript');

test('transcript: the reply after an answer with figures is saved as the placeholder, through its checkpoints, and only that reply', () => {
    let clock = 1000;
    const r = createTranscriptRedactor({ now: () => clock });
    const user = (id, content) => ({ id, role: 'user', content, words: [{ text: content, start: 1, attribution: 'unattributed' }] });
    const reply = (id, content) => ({ id, role: 'assistant', content });
    assert.equal(r.redact(reply('a0', 'Let me check.')).content, 'Let me check.', 'before the answer');
    r.answered();
    assert.equal(r.redact(user('q1', 'What is my balance?')).content, 'What is my balance?', 'the question is kept');
    assert.equal(r.redact(reply('a1', 'You have 1,400')).content, lightning.HISTORY_PLACEHOLDER);
    assert.equal(r.redact(reply('a1', 'You have 1,400,321 sats.')).content, lightning.HISTORY_PLACEHOLDER, 'later checkpoints too');
    assert.equal(r.redact(user('q2', 'Thanks. What is the weather?')).content, 'Thanks. What is the weather?');
    assert.equal(r.redact(reply('a2', 'Sunny.')).content, 'Sunny.', 'the next reply is kept');
    assert.equal(r.redact(reply('a1', 'You have 1,400,321 sats.')).content, lightning.HISTORY_PLACEHOLDER, 'a re-save of the old reply (word attribution) stays replaced');
    // An answer whose reply never came (cancelled): after the window, replies are kept again.
    r.answered(); clock += WINDOW_MS + 1;
    assert.equal(r.redact(reply('a3', 'Hello.')).content, 'Hello.');
});

test('Unmute "repeat that": the saved transcript holds no figures, so local voice reading it never sees them', { skip: socketSkip }, async () => {
    const StreamingTranscript = require('../../modules/streaming-transcript');
    const { ConversationHistory } = require('../../lib/conversation-history');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-transcript-'));
    const lnd = await fakeLnd();
    const store = new ConversationHistory(path.join(dir, 'local.json'));
    const redactor = createTranscriptRedactor();
    const ep = await endpoint(lnd, { context: async () => ({ recognised: true, voices: [OWNER.voices[0]] }) });
    ep.server.onAnswer = () => redactor.answered();
    try {
        const transcript = new StreamingTranscript({ transcriptSession: () => store.load(), saveTranscript: (epoch, turn) => store.upsert(epoch, redactor.redact(turn)) }, () => {}, { wordDeltas: true });
        await transcript.start();
        for (const word of ['What', 'is', 'my', 'balance?']) transcript.event({ type: 'conversation.item.input_audio_transcription.delta', delta: word, start_time: 1 });
        // The backend's tool call reaches Nodie's endpoint before she starts to speak.
        const answer = await askNodie({ dir: ep.dir, args: { topic: 'balance' }, turn: freshTurn('What is my balance?') });
        assert.equal(answer.status, 'ok');
        for (const word of ['You', 'have', '1,400,000', 'sats', 'confirmed.']) transcript.event({ type: 'response.text.delta', delta: word });
        transcript.event({ type: 'response.done' });
        await transcript.queue;
        const saved = JSON.stringify(await store.load());
        assert.ok(!saved.includes('1,400,000'), 'the reply is not in local.json');
        assert.ok(saved.includes('What is my balance?') && saved.includes('call lightning_summary again'));
        // A withheld answer does not mark anything: the refusal itself is saved as said.
        ep.server.context = async () => ({});
        redactor.answered = () => assert.fail('withheld answers are not figures');
        assert.equal((await askNodie({ dir: ep.dir, args: { topic: 'balance' }, turn: freshTurn('What is my balance?') })).status, 'withheld');
        // Later, local voice reads that file: a stranger's "repeat that" gets no figures from history.
        const rig = localVoiceRig();
        rig.voice.historyStore = store;
        rig.observation = STRANGER_SPEAKING; rig.utterance = 'Nodie, repeat that';
        await rig.voice.converse(new Uint8Array(200));
        const seen = JSON.stringify(rig.sent);
        assert.ok(!seen.includes('1,400,000'));
        assert.ok(seen.includes('call lightning_summary again'));
    } finally { await ep.close(); lnd.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
