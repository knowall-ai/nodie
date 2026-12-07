// Off screen, an announcement becomes a silent pop-up through Sofa's notify command
// (docs/SOFA-SCREEN.adoc). Tested against a fake Sofa control socket for every reply.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SofaScreen, notifyText, NOTIFY_MAX } = require('../../lib/sofa-screen');
const { Announcements, BANNER_LIMITS, BANNER_MARGIN_MS, ABSENT_MS } = require('../../lib/announcements');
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

/** A queue with fake time and timers; the banner records what it was asked to show. */
function budgeted({ reply = () => Promise.resolve({ ok: true }), mode = 'popup' } = {}) {
    let presence = 'here', time = 0;
    const sent = [], sentAt = [], banners = [], timers = [], spoken = [];
    const q = new Announcements({
        enabled: () => true, now: () => time, away: () => presence === 'away',
        synthesize: async text => { spoken.push(text); return new Uint8Array(44); },
        banner: text => { if (mode !== 'popup') return null; sent.push(text); sentAt.push(time); return reply(text); },
        onBanner: code => banners.push(code),
        timers: { setTimeout: (fn, ms) => { const timer = { fn, at: time + ms }; timers.push(timer); return timer; }, clearTimeout: timer => { const index = timers.indexOf(timer); if (index !== -1) timers.splice(index, 1); } }
    });
    const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };
    const tick = async ms => {
        time += ms;
        for (const timer of timers.splice(0).filter(t => { if (t.at <= time) return true; timers.push(t); return false; })) timer.fn();
        await flush();
    };
    /** Advance to `target`, firing each timer at its own time, in order. */
    const runTo = async target => {
        for (;;) {
            const due = timers.filter(t => t.at <= target).sort((a, b) => a.at - b.at)[0];
            if (!due) break;
            timers.splice(timers.indexOf(due), 1); time = Math.max(time, due.at); due.fn(); await flush();
        }
        time = target;
    };
    return { q, sent, sentAt, runTo, banners, spoken, timers, flush, tick, at: value => time = value, away: () => { presence = 'away'; q.presenceChanged('away'); }, here: () => { presence = 'here'; q.presenceChanged('here'); } };
}

test('going away offers what is already waiting as pop-ups, oldest first, within Sofa\'s budget', async () => {
    const h = budgeted();
    // Two waiting while she is on screen (deferred: she was busy).
    h.q.offer('one'); h.at(5000); h.q.offer('two');
    await h.flush(); assert.deepEqual(h.sent, [], 'on screen: no pop-ups');
    h.at(6000); h.away(); await h.flush();
    assert.deepEqual(h.sent, [], 'not until the absence is real (three seconds)');
    assert.equal(ABSENT_MS, 3000); assert.equal(h.timers[0].at, 9000);
    await h.tick(2999); assert.deepEqual(h.sent, []);
    await h.tick(1);
    assert.deepEqual(BANNER_LIMITS, [{ count: 2, windowMs: 10000 }, { count: 4, windowMs: 60000 }]); assert.equal(BANNER_MARGIN_MS, 250);
    assert.deepEqual(h.sent, ['one', 'two'], 'oldest first, two at once');
    // A third while away: two in the last ten seconds, so it waits for the earliest allowed time instead of being refused by Sofa.
    h.at(10000); h.q.offer('three'); await h.flush();
    assert.deepEqual(h.sent, ['one', 'two']); assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].at, 19250, 'ten seconds (plus the margin) after the older of the two');
    await h.tick(9249); assert.deepEqual(h.sent, ['one', 'two']);
    await h.tick(1);
    assert.deepEqual(h.sent, ['one', 'two', 'three']);
    assert.equal(h.q.waiting(), 0); assert.deepEqual(h.banners, ['shown', 'shown', 'shown']);
});

test('away, a doorbell is the next pop-up, ahead of ordinary ones waiting for Sofa\'s budget', async () => {
    const h = budgeted(); h.away();
    h.q.offer('media 0'); await h.flush(); h.at(5000); h.q.offer('media 1'); await h.flush();
    h.at(10000); h.q.offer('media 2'); await h.flush();
    assert.deepEqual(h.sent, ['media 0', 'media 1'], 'budget used: media 2 waits');
    h.at(10100); h.q.offer('Someone is at the front door', { urgent: true }); await h.flush();
    assert.deepEqual(h.sent, ['media 0', 'media 1'], 'the doorbell waits for the budget too');
    await h.runTo(30000);
    assert.deepEqual(h.sent, ['media 0', 'media 1', 'Someone is at the front door', 'media 2']);
    assert.deepEqual(h.sentAt, [0, 5000, 10250, 15250]);
});

/** At most `count` sends in any window of `windowMs`, for every Sofa limit. */
function withinSofaLimits(times) {
    for (const { count, windowMs } of BANNER_LIMITS) {
        for (const start of times) assert.ok(times.filter(at => at >= start && at < start + windowMs).length <= count, `more than ${count} in ${windowMs} ms: ${times}`);
    }
}

test('Sofa\'s sliding limits hold: offers at 0, 5, 16, 31 and 46 s give at most four in any minute', async () => {
    const h = budgeted(); h.away();
    for (const [i, at] of [0, 5000, 16000, 31000, 46000].entries()) { await h.runTo(at); h.q.offer(`message ${i}`); await h.flush(); }
    assert.deepEqual(h.sentAt, [0, 5000, 16000, 31000], 'the fifth would be the fifth in a minute: it waits');
    await h.runTo(60249); assert.equal(h.sent.length, 4);
    await h.runTo(60250);
    assert.deepEqual(h.sentAt, [0, 5000, 16000, 31000, 60250], 'sent at the earliest allowed time');
    withinSofaLimits(h.sentAt);
    assert.deepEqual(h.banners, ['shown', 'shown', 'shown', 'shown', 'shown']);
});

test('a steady stream of offers never exceeds two in ten seconds or four in a minute', async () => {
    const h = budgeted(); h.away();
    // An offer every five seconds for two minutes (the queue keeps up to five waiting).
    for (let i = 0; i < 24; i++) { await h.runTo(i * 5000); h.q.offer(`message ${i}`); await h.flush(); }
    await h.runTo(200000);
    assert.ok(h.sent.length >= 8); withinSofaLimits(h.sentAt);
});

test('what the limits hold back is spoken on return, and nothing more is sent once she is back', async () => {
    const h = budgeted(); h.away();
    for (let i = 0; i < 5; i++) { h.at(i * 5000); h.q.offer(`message ${i}`); await h.flush(); }
    // 0, 5, 15 (ten seconds after 5 s is too soon at 10 s), 20 s: four sent, the fifth waits.
    assert.deepEqual(h.sentAt, [0, 5000, 15000, 20000]);
    h.here();
    await h.q.take(false);
    assert.deepEqual(h.spoken, ['message 4']);
    await h.runTo(200000);
    assert.equal(h.sent.length, 4, 'back on screen: no more pop-ups');
});

test('each waiting one is tried as a pop-up once; a refused one is held, not retried', async () => {
    const h = budgeted({ reply: () => Promise.reject(Object.assign(Error('locked'), { code: 'locked' })) });
    h.q.offer('Dinner is ready'); h.away(); await h.flush();
    await h.tick(60000); h.away(); await h.flush();
    assert.deepEqual(h.sent, ['Dinner is ready']); assert.deepEqual(h.banners, ['locked']); assert.equal(h.q.waiting(), 1);
});

test('"Wait until I\'m back" sends nothing when she goes away and keeps the budget', async () => {
    const h = budgeted({ mode: 'wait' });
    h.q.offer('one'); h.at(5000); h.q.offer('two'); h.away(); await h.flush();
    assert.deepEqual(h.sent, []); assert.equal(h.q.waiting(), 2); assert.deepEqual(h.q.bannerTimes, [], 'nothing counted against the limits');
});

test('a presence flap never puts up a pop-up for what was already waiting', async () => {
    const h = budgeted();
    h.q.offer('one'); h.at(5000); h.q.offer('two');
    h.at(6000); h.away(); await h.flush();
    h.at(6001); h.here(); await h.flush();
    assert.equal(h.timers.length, 0, 'the timer is cleared on return');
    await h.tick(60000); assert.deepEqual(h.sent, []);
    // A one-millisecond flap, then her return: still spoken normally (no lead-in after a flap).
    const again = budgeted();
    again.q.offer('one'); again.at(5000); again.q.offer('two');
    again.at(6000); again.away(); again.at(6001); again.here(); await again.flush();
    await again.q.take(false); again.at(7000); await again.q.take(false);
    assert.deepEqual(again.spoken, ['one', 'two']); assert.deepEqual(again.sent, []);
});

test('one that arrives while she is away still goes at once', async () => {
    const h = budgeted(); h.away();
    h.at(1); h.q.offer('Someone is at the door'); await h.flush();
    assert.deepEqual(h.sent, ['Someone is at the door']);
});

test('the refill timer is cleared on return and by dispose()', async () => {
    const h = budgeted(); h.away();
    for (let i = 0; i < 3; i++) { h.at(i * 5000); h.q.offer(`message ${i}`); await h.flush(); }
    assert.equal(h.timers.length, 1, 'waiting for the limits');
    h.here(); assert.equal(h.timers.length, 0);
    const d = budgeted(); d.away();
    for (let i = 0; i < 3; i++) { d.at(i * 5000); d.q.offer(`message ${i}`); await d.flush(); }
    assert.equal(d.timers.length, 1);
    d.q.dispose(); assert.equal(d.timers.length, 0);
    await d.q.drainBanners(); await d.tick(60000);
    assert.deepEqual(d.sent, ['message 0', 'message 1'], 'nothing more after dispose');
    assert.match(fs.readFileSync('main.js', 'utf8'), /app\.on\('before-quit', \(\) => announcements\.dispose\(\)\)/);
});

test('popup: a reply pop-up while away, now or never, within the same Sofa budget as the announcements', async () => {
    const { Announcements } = require('../../lib/announcements');
    let time = 1000000, away = true, setting = 'popup';
    const sent = [];
    const q = new Announcements({ enabled: () => true, now: () => time, away: () => away, synthesize: async () => new Uint8Array(44), banner: text => setting === 'popup' ? (sent.push(text), Promise.resolve({ ok: true })) : null });
    assert.equal(await q.popup('Sunny.'), 'shown');
    assert.equal(await q.popup('Rain later.'), 'shown');
    assert.equal(await q.popup('Third in ten seconds.'), 'rate_limited', 'Sofa allows two in any 10 s');
    assert.deepEqual(sent, ['Sunny.', 'Rain later.']);
    assert.equal(q.waiting(), 0, 'never queued to be spoken later');
    time += 11000;
    assert.equal(await q.popup('Later.'), 'shown');
    away = false; assert.equal(await q.popup('Here.'), 'here');
    away = true; setting = 'wait'; time += 11000; assert.equal(await q.popup('Wait.'), 'off');
    const failing = new Announcements({ enabled: () => true, away: () => true, synthesize: async () => new Uint8Array(44), banner: () => Promise.reject(Object.assign(new Error('x'), { code: 'rate_limited' })) });
    assert.equal(await failing.popup('x'), 'rate_limited');
    assert.equal(await new Announcements({ enabled: () => true, away: () => true, synthesize: async () => new Uint8Array(44) }).popup('x'), 'unavailable');
});
