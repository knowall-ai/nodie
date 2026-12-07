// Off screen, an announcement becomes a silent pop-up through Sofa's notify command
// (docs/SOFA-SCREEN.adoc). Tested against a fake Sofa control socket for every reply.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SofaScreen, notifyText, NOTIFY_MAX } = require('../../lib/sofa-screen');
const { Announcements } = require('../../lib/announcements');
const schema = require('../../lib/config-schema');
// Never touch a real Sofa socket from the developer's session.
process.env.XDG_RUNTIME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sofa-runtime-'));

/** A fake Sofa control socket: private 0700 directory, 0600 socket, one JSON line each way. */
async function fakeSofa(reply = () => ({ ok: true })) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sofa-notify-'));
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, 'control.sock'), requests = [];
    const server = net.createServer(socket => {
        let buffer = '';
        socket.on('data', chunk => {
            buffer += chunk;
            if (!buffer.includes('\n')) return;
            const message = JSON.parse(buffer.slice(0, buffer.indexOf('\n')));
            requests.push(message);
            socket.end(JSON.stringify(reply(message)) + '\n');
        });
        socket.on('error', () => {});
    });
    await new Promise(resolve => server.listen(file, resolve));
    fs.chmodSync(file, 0o600);
    return { file, requests, close: () => new Promise(resolve => server.close(() => { fs.rmSync(dir, { recursive: true, force: true }); resolve(); })) };
}

const REPLIES = {
    shown: { ok: true },
    locked: { ok: false, error: 'locked' },
    rate_limited: { ok: false, error: 'rate_limited' },
    invalid: { ok: false, error: 'invalid', message: 'text must be 1-140 characters' },
    'needs-update': { ok: false, error: 'invalid', message: 'Unknown command' }
};

test('notify sends exactly the agreed request and maps every reply', async () => {
    for (const [code, reply] of Object.entries(REPLIES)) {
        const sofa = await fakeSofa(() => reply);
        const screen = new SofaScreen({ file: sofa.file });
        try {
            if (code === 'shown') assert.deepEqual(await screen.notify('Dinner is ready'), { ok: true });
            else await assert.rejects(screen.notify('Dinner is ready'), error => error.code === code);
            assert.deepEqual(sofa.requests, [{ v: 1, cmd: 'notify', text: 'Dinner is ready', source: 'nodie', icon: 'nodie' }]);
        } finally { await sofa.close(); }
    }
    // No Sofa at all: unavailable, nothing sent.
    await assert.rejects(new SofaScreen({ file: path.join(process.env.XDG_RUNTIME_DIR, 'none', 'control.sock') }).notify('hi'), error => error.code === 'unavailable');
});

test('banner text is sanitised and shortened to at most 140 characters', async () => {
    assert.equal(notifyText('  Someone​ is\n at the\tdoor ‮ '), 'Someone is at the door');
    assert.equal(notifyText('\u0000​ '), '');
    const long = 'The washing machine has finished its cycle and the clothes are ready to be hung out to dry before the rain arrives later this afternoon, so be quick';
    const short = notifyText(long);
    assert.ok([...short].length <= NOTIFY_MAX, short); assert.equal(NOTIFY_MAX, 140);
    assert.match(short, /^The washing machine .* rain arrives later this afternoon…$/, 'cut at a word boundary with an ellipsis');
    assert.equal([...notifyText('🔔'.repeat(200))].length, 140);
    // Nothing left after cleaning: refused before connecting.
    const sofa = await fakeSofa();
    try { await assert.rejects(new SofaScreen({ file: sofa.file }).notify('​'), error => error.code === 'invalid'); assert.equal(sofa.requests.length, 0); }
    finally { await sofa.close(); }
});

/** The queue as main wires it: banner through a real SofaScreen against the fake socket. */
function wired(sofa, { mode = 'popup' } = {}) {
    let presence = 'away', time = 0;
    const spoken = [], logs = [], banners = [], screen = new SofaScreen({ file: sofa.file });
    const q = new Announcements({
        enabled: () => true, now: () => time, away: () => presence === 'away',
        synthesize: async text => { spoken.push(text); return new Uint8Array(44); },
        log: code => logs.push(code),
        banner: text => mode === 'popup' ? screen.notify(text) : null,
        onBanner: code => banners.push(code)
    });
    return { q, spoken, logs, banners, here: () => presence = 'here', at: value => time = value };
}
const settle = async q => { for (let i = 0; i < 50 && q.queue.some(item => item.sending); i++) await new Promise(resolve => setTimeout(resolve, 5)); };

test('away + Sofa shows it: delivered as a pop-up and never spoken later', async () => {
    const sofa = await fakeSofa();
    try {
        const h = wired(sofa);
        assert.equal(h.q.offer('Someone is at the door'), true);
        await settle(h.q);
        assert.deepEqual(h.banners, ['shown']); assert.equal(h.q.waiting(), 0);
        h.here(); assert.equal(await h.q.take(false), null); assert.deepEqual(h.spoken, []);
        assert.equal(sofa.requests[0].text, 'Someone is at the door');
    } finally { await sofa.close(); }
});

test('locked, rate limited, invalid and older Sofa keep holding; she says it when back', async () => {
    for (const code of ['locked', 'rate_limited', 'invalid', 'needs-update']) {
        const sofa = await fakeSofa(() => REPLIES[code]);
        try {
            const h = wired(sofa);
            h.q.offer('Dinner is ready'); await settle(h.q);
            assert.deepEqual(h.banners, [code]); assert.equal(h.q.waiting(), 1);
            h.here(); assert.ok((await h.q.take(false)).audio);
            assert.deepEqual(h.spoken, ['Dinner is ready']);
        } finally { await sofa.close(); }
    }
});

test('no Sofa socket: unavailable, held as before', async () => {
    const h = wired({ file: path.join(process.env.XDG_RUNTIME_DIR, 'missing', 'control.sock') });
    h.q.offer('Dinner is ready'); await settle(h.q);
    assert.deepEqual(h.banners, ['unavailable']); assert.equal(h.q.waiting(), 1);
});

test('"Wait until I\'m back" sends nothing to Sofa; on screen she speaks without a pop-up', async () => {
    const sofa = await fakeSofa();
    try {
        const h = wired(sofa, { mode: 'wait' });
        h.q.offer('Dinner is ready'); await settle(h.q);
        assert.equal(sofa.requests.length, 0); assert.deepEqual(h.banners, []); assert.equal(h.q.waiting(), 1);
        const here = wired(sofa); here.here();
        here.q.offer('Someone is at the door'); await settle(here.q);
        assert.equal(sofa.requests.length, 0, 'here: spoken, never a pop-up');
        assert.ok((await here.q.take(false)).audio); assert.deepEqual(here.spoken, ['Someone is at the door']);
    } finally { await sofa.close(); }
});

test('while the pop-up is being sent it is not handed over, so it cannot be both shown and spoken', async () => {
    let answer;
    const q = new Announcements({ enabled: () => true, away: () => away, synthesize: async () => new Uint8Array(44), banner: () => new Promise(resolve => answer = resolve) });
    let away = true;
    q.offer('Dinner is ready'); away = false;
    assert.equal(q.hasPending(), false); assert.equal(await q.take(false), null);
    answer({ ok: true }); await new Promise(resolve => setImmediate(resolve));
    assert.equal(q.waiting(), 0);
});

test('the off-screen setting defaults to a pop-up and accepts only popup or wait', () => {
    assert.equal(schema.normalize().ANNOUNCEMENTS_AWAY, 'popup');
    assert.equal(schema.normalize({ announcementsAway: 'wait' }).ANNOUNCEMENTS_AWAY, 'wait');
    assert.equal(schema.normalize({ ANNOUNCEMENTS_AWAY: 'shout' }).ANNOUNCEMENTS_AWAY, 'popup');
    schema.validateSettingsPatch({ ANNOUNCEMENTS_AWAY: 'wait' });
    assert.throws(() => schema.validateSettingsPatch({ ANNOUNCEMENTS_AWAY: 'shout' }));
    const html = fs.readFileSync('settings.html', 'utf8');
    assert.match(html, /<label for="announcementsAway">When I'm off screen<\/label>/);
    assert.match(html, /<option value="popup">Show a pop-up<\/option>\s*<option value="wait">Wait until I'm back<\/option>/);
    const main = fs.readFileSync('main.js', 'utf8');
    assert.match(main, /banner: text => config\(\)\.ANNOUNCEMENTS_AWAY === 'popup' \? sofaScreen\.notify\(text\) : null/);
    assert.match(main, /onBanner: code => logger\.write\('info', 'announcement\.banner', \{ code \}\)/);
});
