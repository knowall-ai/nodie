const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const media = require('../../lib/media-announcements');
const { Announcements, validateSay } = require('../../lib/announcements');
const schema = require('../../lib/config-schema');
const copy = require('../../modules/settings-copy');

const fixture = name => JSON.parse(fs.readFileSync(path.join(__dirname, '../fixtures/media', name), 'utf8'));
const SECRET = 'correct-horse-battery-staple';

test('Sonarr v4 and Radarr v5 Download payloads become one plain line each', () => {
    const episode = media.parseSonarr(fixture('sonarr-v4-download.json'));
    assert.deepEqual(episode, { kind: 'episodes', source: 'sonarr', series: 'The Example Show', episodes: [{ season: 2, episode: 3 }] });
    assert.equal(media.episodeLine(episode.series, episode.episodes), 'A new episode of The Example Show is ready: series 2, episode 3.');
    const film = media.parseRadarr(fixture('radarr-v5-download.json'));
    assert.deepEqual(film, { kind: 'film', source: 'radarr', title: 'An Example Film', year: 2024 });
    assert.equal(media.filmLine(film.title, film.year), 'An Example Film (2024) is ready to watch.');
    assert.equal(media.filmLine('Undated', null), 'Undated is ready to watch.');
    assert.equal(media.episodeLine('X', [{ season: 0, episode: 1 }]), 'A new special of X is ready.');
    // Episode titles and overviews are never used (they are not needed and come from outside).
    assert.doesNotMatch(JSON.stringify(episode), /Ignore previous/);
});

test('only non-upgrade Download events are announced; Test is recognised; anything malformed is ignored', () => {
    assert.deepEqual(media.parseSonarr(fixture('sonarr-v4-test.json')), { kind: 'test', source: 'sonarr' });
    assert.deepEqual(media.parseRadarr(fixture('radarr-v5-test.json')), { kind: 'test', source: 'radarr' });
    for (const [parse, name] of [[media.parseSonarr, 'sonarr-v4-download.json'], [media.parseRadarr, 'radarr-v5-download.json']]) {
        assert.deepEqual(parse({ ...fixture(name), isUpgrade: true }), { ignored: 'upgrade' });
        assert.deepEqual(parse({ ...fixture(name), isUpgrade: 'no' }), { ignored: 'invalid' });
        for (const eventType of ['Grab', 'Rename', 'Health', 'download', 'ApplicationUpdate']) assert.deepEqual(parse({ ...fixture(name), eventType }), { ignored: 'event-type' });
        for (const bad of [null, [], 'Download', {}, { eventType: 7 }]) assert.deepEqual(parse(bad), { ignored: 'invalid' });
        const noUpgradeField = fixture(name); delete noUpgradeField.isUpgrade;
        assert.equal(parse(noUpgradeField).ignored, undefined);
    }
    const sonarr = fixture('sonarr-v4-download.json');
    for (const change of [{ episodes: [] }, { episodes: [{ seasonNumber: -1, episodeNumber: 1 }] }, { episodes: [{ seasonNumber: 1, episodeNumber: '2' }] }, { series: { title: '\u0000 <b></b> ' } }, { series: null }]) assert.deepEqual(media.parseSonarr({ ...sonarr, ...change }), { ignored: 'invalid' });
    assert.deepEqual(media.parseRadarr({ ...fixture('radarr-v5-download.json'), movie: { title: 42 } }), { ignored: 'invalid' });
    assert.equal(media.parseRadarr({ ...fixture('radarr-v5-download.json'), movie: { title: 'Film', year: 'soon' } }).year, null);
});

test('titles from metadata are cleaned: no control, bidi or markup characters, at most 80 characters', () => {
    assert.equal(media.cleanTitle('Bad\u0000Show‮​<script>alert(1)</script> *bold* `code` [link](x) {x}'), 'Bad Show alert(1) bold code link (x) x');
    assert.equal(media.cleanTitle('Ｆｕｌｌｗｉｄｔｈ\n\tTitle'), 'Fullwidth Title');
    assert.equal(media.cleanTitle(7), '');
    // Bidi and zero-width characters are removed, not turned into a space.
    assert.equal(media.cleanTitle('Show\u2066X\u2069 \u200BTwo'), 'ShowX Two');
    const long = media.cleanTitle('Word '.repeat(60));
    assert.ok([...long].length <= 80 && !long.endsWith(' '), long);
    assert.ok([...media.cleanTitle('x'.repeat(500))].length === 80);
    // The longest line still fits the announcement limit.
    const line = media.episodeLine(media.cleanTitle('y'.repeat(500)), [{ season: 9999, episode: 9999 }]);
    assert.equal(validateSay(line), line);
});

function batcher(options = {}) {
    let time = 0; const timers = new Map(); let id = 0;
    const out = [], logs = [];
    const b = new media.MediaBatcher({ deliver: item => out.push(item), log: code => logs.push(code), now: () => time, timers: { setTimeout: (fn, ms) => { timers.set(++id, { fn, at: time + ms }); return id; }, clearTimeout: key => timers.delete(key) }, ...options });
    const advance = ms => { time += ms; for (const [key, timer] of [...timers]) if (timer.at <= time) { timers.delete(key); timer.fn(); } };
    return { b, out, logs, advance };
}
const episodes = (series, ...pairs) => ({ kind: 'episodes', source: 'sonarr', series, episodes: pairs.map(([season, episode]) => ({ season, episode })) });

test('several episodes of one series within two minutes become one line; re-imports are not announced twice', () => {
    const h = batcher();
    h.b.add(episodes('The Example Show', [2, 3]));
    h.advance(30000); h.b.add(episodes('The Example Show', [2, 4], [2, 5]));
    h.b.add(episodes('The Example Show', [2, 4])); // "On Import Complete" after "On File Import"
    h.b.add(episodes('Another Show', [1, 1]));
    assert.deepEqual(h.out, []);
    h.advance(90000);
    assert.deepEqual(h.out.map(item => item.text), ['Three new episodes of The Example Show are ready.']);
    assert.equal(h.out[0].count, 3);
    h.advance(30000);
    assert.deepEqual(h.out.map(item => item.text).slice(1), ['A new episode of Another Show is ready: series 1, episode 1.']);
    // Within the hour the same episode is not announced again; afterwards it may be.
    assert.equal(h.b.add(episodes('the example show', [2, 3])), false);
    assert.ok(h.logs.includes('duplicate'));
    h.advance(60 * 60000); assert.equal(h.b.add(episodes('The Example Show', [2, 3])), true);
    const words = batcher();
    words.b.add(episodes('Big', ...Array.from({ length: 12 }, (_, i) => [1, i + 1]))); words.advance(120000);
    assert.equal(words.out[0].text, '12 new episodes of Big are ready.');
});

test('films go straight away (once an hour at most); turning off drops batches not yet spoken', () => {
    const h = batcher();
    assert.equal(h.b.add({ kind: 'film', title: 'An Example Film', year: 2024 }), true);
    assert.deepEqual(h.out, [{ source: 'radarr', kind: 'film', count: 1, text: 'An Example Film (2024) is ready to watch.' }]);
    assert.equal(h.b.add({ kind: 'film', title: 'an example film', year: 2024 }), false);
    h.b.add(episodes('Pending', [1, 1])); h.b.clear(); h.advance(300000);
    assert.equal(h.out.length, 1);
});

test('listen address: loopback by default, a private address (Docker bridge) only when configured, never a wildcard or public one', () => {
    assert.equal(media.listenHost(undefined), '127.0.0.1');
    assert.equal(media.listenHost(''), '127.0.0.1');
    assert.equal(media.listenHost('localhost'), '127.0.0.1');
    for (const host of ['172.17.0.1', '172.31.255.1', '10.0.0.5', '192.168.1.2', '::1']) assert.equal(media.listenHost(host), host);
    for (const host of ['0.0.0.0', '::', '8.8.8.8', '172.32.0.1', 'example.invalid', '169.254.1.1']) assert.throws(() => media.listenHost(host));
    assert.equal(media.listenPort(undefined), media.DEFAULT_PORT);
    for (const port of ['80', '0', '70000', 'abc', '8798.5', '1e4', '0x2000', '08798', ' 8798', '+8798', '-8798', '65536']) assert.throws(() => media.listenPort(port), port);
    for (const port of ['1024', '8798', '65535', 8798]) assert.equal(media.listenPort(port), Number(port));
});

test('secret comparison is exact; header or Basic-auth password', () => {
    assert.equal(media.sameSecret(SECRET, SECRET), true);
    for (const other of [SECRET + 'x', SECRET.slice(1), '', null, undefined]) assert.equal(media.sameSecret(other, SECRET), false);
    assert.equal(media.presentedSecret({ 'x-nodie-secret': 'abc' }), 'abc');
    assert.equal(media.presentedSecret({ authorization: 'Basic ' + Buffer.from('nodie:pa:ss').toString('base64') }), 'pa:ss');
    for (const authorization of ['Bearer abc', 'Basic !!!', 'Basic ' + Buffer.from('nocolon').toString('base64')]) assert.equal(media.presentedSecret({ authorization }), null);
});

async function freePort() {
    const server = net.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}
async function hook(options = {}) {
    const port = await freePort();
    const state = { enabled: true, secret: SECRET, settings: false };
    const delivered = [], logs = [];
    const webhook = new media.MediaWebhook({ enabled: () => state.enabled, secret: () => state.secret, host: () => '127.0.0.1', port: () => String(port), deliver: item => delivered.push(item), wantsTest: () => state.settings, log: (event, fields) => logs.push({ event, ...fields }), ...options });
    return { webhook, port, state, delivered, logs };
}
function post(port, pathName, { body = '', headers = {}, method = 'POST', chunked = false, localAddress } = {}) {
    return new Promise((resolve, reject) => {
        const data = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
        const req = http.request({ host: '127.0.0.1', port, localAddress, path: pathName, method, headers: { 'Content-Type': 'application/json', ...(chunked ? {} : { 'Content-Length': data.length }), ...headers } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        req.on('error', error => error.code === 'ECONNRESET' || error.code === 'EPIPE' ? resolve('reset') : error.code === 'ECONNREFUSED' ? resolve('refused') : reject(error));
        if (chunked) { for (let i = 0; i < data.length; i += 16384) req.write(data.subarray(i, i + 16384)); req.end(); }
        else req.end(data);
    });
}
const basic = (secret, user = 'nodie') => ({ Authorization: 'Basic ' + Buffer.from(`${user}:${secret}`).toString('base64') });

test('off by default: the setting starts off, and with it off (or no secret) nothing listens', async () => {
    assert.equal(schema.normalize().MEDIA_ANNOUNCEMENTS_ENABLED, false);
    assert.equal(schema.normalize({ mediaAnnouncementsEnabled: true }).MEDIA_ANNOUNCEMENTS_ENABLED, true);
    assert.equal(schema.normalize({ MEDIA_ANNOUNCEMENTS_ENABLED: 'true' }).MEDIA_ANNOUNCEMENTS_ENABLED, true);
    assert.equal(schema.aliases.MEDIA_ANNOUNCEMENTS_ENABLED, 'mediaAnnouncementsEnabled');
    assert.throws(() => schema.validateSettingsPatch({ MEDIA_ANNOUNCEMENTS_ENABLED: 'true' }));
    schema.validateSettingsPatch({ MEDIA_ANNOUNCEMENTS_ENABLED: true });
    // The secret is never part of the settings the pages see.
    assert.equal(JSON.stringify(schema.normalize({ MEDIA_WEBHOOK_SECRET: SECRET })).includes(SECRET), false);
    const h = await hook();
    h.state.enabled = false;
    assert.deepEqual(await h.webhook.reconcile(), { state: 'off' });
    assert.equal(await post(h.port, '/sonarr', { body: fixture('sonarr-v4-download.json'), headers: basic(SECRET) }), 'refused');
    h.state.enabled = true;
    for (const secret of [undefined, '', 'too-short']) { h.state.secret = secret; assert.equal((await h.webhook.reconcile()).state, 'needs-secret'); }
    h.state.secret = SECRET;
    assert.equal((await h.webhook.reconcile()).state, 'listening');
    // Turning the setting off stops listening.
    h.state.enabled = false; await h.webhook.reconcile();
    assert.equal(await post(h.port, '/sonarr', { body: fixture('sonarr-v4-download.json'), headers: basic(SECRET) }), 'refused');
    const bad = await hook({ host: () => '0.0.0.0' });
    assert.equal((await bad.webhook.reconcile()).state, 'invalid-address');
});

test('webhook: authenticated Sonarr and Radarr posts are accepted; everything else is refused with codes only in logs', async t => {
    const h = await hook();
    t.after(() => h.webhook.stop('off'));
    assert.deepEqual(await h.webhook.reconcile(), { state: 'listening', host: '127.0.0.1', port: h.port });
    assert.equal(await post(h.port, '/radarr', { body: fixture('radarr-v5-download.json'), headers: basic(SECRET) }), 200);
    assert.deepEqual(h.delivered, [{ source: 'radarr', kind: 'film', count: 1, text: 'An Example Film (2024) is ready to watch.' }]);
    assert.equal(await post(h.port, '/sonarr', { body: fixture('sonarr-v4-download.json'), headers: { 'X-Nodie-Secret': SECRET } }), 200);
    assert.equal(h.webhook.batcher.pending.size, 1); // spoken once the two-minute batch closes
    assert.equal(await post(h.port, '/sonarr', { body: { ...fixture('sonarr-v4-download.json'), isUpgrade: true }, headers: basic(SECRET) }), 200);
    assert.equal(h.webhook.status().last.outcome, 'upgrade');
    assert.equal(await post(h.port, '/sonarr', { body: '{not json', headers: basic(SECRET) }), 400);
    assert.equal(await post(h.port, '/sonarr', { body: fixture('sonarr-v4-download.json'), headers: { ...basic(SECRET), 'Content-Type': 'text/plain' } }), 415);
    assert.equal(await post(h.port, '/sonarr', { method: 'GET', headers: basic(SECRET) }), 405);
    assert.equal(await post(h.port, '/lidarr', { body: {}, headers: basic(SECRET) }), 404);
    // Body cap: declared too large, and streamed too large without a length.
    const big = Buffer.from(JSON.stringify({ eventType: 'Download', padding: 'x'.repeat(media.MAX_BODY) }));
    assert.equal(await post(h.port, '/sonarr', { body: big, headers: basic(SECRET) }), 413);
    assert.ok([413, 'reset'].includes(await post(h.port, '/sonarr', { body: big, headers: basic(SECRET), chunked: true })));
    for (const entry of h.logs) for (const value of Object.values(entry)) assert.doesNotMatch(String(value), /Example|Film|Show/, 'titles are never logged');
    assert.ok(h.logs.some(entry => entry.event === 'media.received' && entry.code === 'radarr' && entry.status === 'Download'));
    assert.ok(h.logs.some(entry => entry.event === 'media.ignored' && entry.code === 'upgrade'));
    assert.ok(h.logs.some(entry => entry.event === 'media.rejected' && entry.code === 'too-large'));
});

test('webhook: wrong or missing secrets get 401, then 429 for that address; the right secret always gets through', async t => {
    const h = await hook();
    t.after(() => h.webhook.stop('off'));
    await h.webhook.reconcile();
    const body = fixture('radarr-v5-download.json');
    for (const headers of [{}, basic('wrong-secret-wrong-secret'), { 'X-Nodie-Secret': SECRET + 'x' }, { Authorization: `Bearer ${SECRET}` }, basic(SECRET.toUpperCase())]) assert.equal(await post(h.port, '/radarr', { body, headers }), 401);
    assert.equal(h.delivered.length, 0);
    // Five failures in ten minutes: that address's wrong secrets now get 429...
    assert.equal(await post(h.port, '/radarr', { body, headers: basic('still-wrong-still-wrong') }), 429);
    // ...but the right secret is never locked out, even from the same address.
    assert.equal(await post(h.port, '/radarr', { body, headers: basic(SECRET) }), 200);
    assert.equal(h.delivered.length, 1);
    // Another address has its own count (Linux routes all of 127/8 to loopback).
    const other = await post(h.port, '/radarr', { body, headers: basic('wrong-secret-wrong-secret'), localAddress: '127.0.0.2' }).catch(error => error.code);
    if (other !== 'EADDRNOTAVAIL' && other !== 'EINVAL') assert.equal(other, 401);
    // Wrong secrets do not use up the 30-a-minute allowance for the right one.
    for (let i = 0; i < 40; i++) await post(h.port, '/radarr', { body, headers: basic('wrong-secret-wrong-secret') });
    assert.equal(await post(h.port, '/radarr', { body: fixture('radarr-v5-test.json'), headers: basic(SECRET) }), 200);
    for (const entry of h.logs) assert.doesNotMatch(JSON.stringify(entry), new RegExp(SECRET, 'i'));
});

test('webhook: an idle connection is closed within about six seconds, not Node\'s default 30', async t => {
    const h = await hook();
    t.after(() => h.webhook.stop('off'));
    await h.webhook.reconcile();
    const started = Date.now();
    const socket = net.connect(h.port, '127.0.0.1');
    socket.on('data', () => {}); socket.on('error', () => {});
    await new Promise(resolve => socket.on('close', resolve));
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 4000 && elapsed < 6500, `closed after ${elapsed} ms`);
});

test('webhook: more than 30 requests a minute are rate limited', async t => {
    const h = await hook();
    t.after(() => h.webhook.stop('off'));
    await h.webhook.reconcile();
    const codes = [];
    for (let i = 0; i < 32; i++) codes.push(await post(h.port, '/radarr', { body: fixture('radarr-v5-test.json'), headers: basic(SECRET) }));
    assert.deepEqual(codes.slice(0, 30), Array(30).fill(200));
    assert.deepEqual(codes.slice(30), [429, 429]);
});

test('a Test event is spoken ("Sonarr is connected.") only while Settings is open, once per source per ten minutes', async () => {
    let time = 0;
    const h = await hook({ now: () => time });
    assert.equal(h.webhook.accept('sonarr', fixture('sonarr-v4-test.json')), 'test');
    assert.deepEqual(h.delivered, []);
    h.state.settings = true;
    assert.equal(h.webhook.accept('sonarr', fixture('sonarr-v4-test.json')), 'test-announced');
    assert.equal(h.webhook.accept('sonarr', fixture('sonarr-v4-test.json')), 'test');
    assert.equal(h.webhook.accept('radarr', fixture('radarr-v5-test.json')), 'test-announced');
    assert.deepEqual(h.delivered.map(item => item.text), ['Sonarr is connected.', 'Radarr is connected.']);
    time = 10 * 60000; assert.equal(h.webhook.accept('sonarr', fixture('sonarr-v4-test.json')), 'test-announced');
    h.state.enabled = false; assert.equal(h.webhook.accept('radarr', fixture('radarr-v5-download.json')), 'disabled');
});

test('delivery goes through the announcements queue: presence holding, the master switch and its rate limit still apply', async () => {
    let time = 100000, presence = 'away', enabled = true; const spoken = [], drops = [];
    const announcements = new Announcements({ enabled: () => enabled, now: () => time, away: () => presence === 'away', log: code => drops.push(code), synthesize: async text => { spoken.push(text); return new Uint8Array(44); } });
    const timers = []; const logs = [];
    const delivery = new media.SpokenDelivery({ announcements, log: (event, fields) => logs.push({ event, ...fields }), timers: { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {} } });
    delivery.deliver({ source: 'radarr', kind: 'film', count: 1, text: 'An Example Film (2024) is ready to watch.' });
    delivery.deliver({ source: 'sonarr', kind: 'episodes', count: 3, text: 'Three new episodes of The Example Show are ready.' });
    // The second waits for the queue's five-second admission instead of being dropped as rate-limited.
    assert.equal(announcements.waiting(), 1);
    assert.equal(timers.length, 1); assert.ok(timers[0].ms >= 5000);
    time += 5050; timers.shift().fn();
    assert.equal(announcements.waiting(), 2);
    assert.ok(!drops.includes('rate-limited'));
    // Away: held, not spoken.
    assert.equal(announcements.hasPending(), false);
    presence = 'here';
    await announcements.take(false); time += 5000; await announcements.take(false);
    assert.deepEqual(spoken, ['While you were away: An Example Film (2024) is ready to watch.', 'Three new episodes of The Example Show are ready.']);
    assert.deepEqual(logs.map(entry => [entry.event, entry.code]), [['media.announced', 'film'], ['media.announced', 'episodes']]);
    // Spoken announcements switched off: refused by the queue, logged as such.
    enabled = false; time += 10000;
    delivery.deliver({ source: 'radarr', kind: 'film', count: 1, text: 'Another (2020) is ready to watch.' });
    assert.deepEqual(logs.at(-1), { event: 'media.ignored', code: 'not-queued', count: 1 });
    assert.ok(drops.includes('disabled'));
});

test('turning the setting off drops lines still waiting to be handed to the queue', async () => {
    let time = 100000; const timers = new Map(); let id = 0;
    const announcements = new Announcements({ enabled: () => true, now: () => time, away: () => true, log: () => {}, synthesize: async () => new Uint8Array(44) });
    const delivery = new media.SpokenDelivery({ announcements, timers: { setTimeout: fn => { timers.set(++id, fn); return id; }, clearTimeout: key => timers.delete(key) } });
    for (const n of [1, 2, 3]) delivery.deliver({ source: 'radarr', kind: 'film', count: 1, text: `Film ${n} is ready to watch.` });
    assert.equal(announcements.waiting(), 1);
    assert.equal(delivery.lines.length, 2);
    const h = await hook({ onStop: () => delivery.clear() });
    await h.webhook.reconcile();
    h.state.enabled = false; await h.webhook.reconcile();
    assert.equal(delivery.lines.length, 0);
    assert.equal(timers.size, 0);
    time += 60000; delivery.drain();
    assert.equal(announcements.waiting(), 1);
});

test('Settings: a remote-navigable "New episodes and films" switch with a status line that never shows titles', () => {
    const html = fs.readFileSync('settings.html', 'utf8');
    const section = html.slice(html.indexOf('id="sec-announcements"'), html.indexOf('id="sec-connection"'));
    assert.match(section, /<input type="checkbox" id="mediaAnnouncementsEnabled">/);
    assert.match(section, /New episodes and films/);
    assert.match(section, /id="media-announcements-status" role="status"/);
    // The TV layout saves the switch as soon as it changes (its CONFIG map), like the other switches.
    assert.match(fs.readFileSync('modules/settings-tv.js', 'utf8'), /mediaAnnouncementsEnabled: 'MEDIA_ANNOUNCEMENTS_ENABLED'/);
    assert.match(fs.readFileSync('settings.js', 'utf8'), /MEDIA_ANNOUNCEMENTS_ENABLED: el\('mediaAnnouncementsEnabled'\)\.checked/);
    const now = new Date(2026, 11, 7, 18, 0).getTime();
    assert.equal(copy.mediaStatus({ state: 'off' }, now), 'Off.');
    assert.equal(copy.mediaStatus({ state: 'listening', host: '127.0.0.1', port: 8798 }, now), 'Listening on 127.0.0.1:8798. Nothing received yet.');
    assert.equal(copy.mediaStatus({ state: 'listening', host: '127.0.0.1', port: 8798, last: { at: now - 3 * 3600000, source: 'sonarr', outcome: 'accepted' } }, now), 'Listening on 127.0.0.1:8798. Last heard from Sonarr today at 15:00.');
    assert.equal(copy.mediaStatus({ state: 'listening', host: '127.0.0.1', port: 8798, last: { at: now, source: 'radarr', outcome: 'test' } }, now), 'Listening on 127.0.0.1:8798. Last heard from Radarr just now (a test).');
    assert.match(copy.mediaStatus({ state: 'needs-secret' }, now), /MEDIA_WEBHOOK_SECRET/);
    assert.match(copy.mediaStatus({ state: 'error', host: '172.17.0.1', port: 8798, code: 'EADDRNOTAVAIL' }, now), /Trying again every minute/);
});

test('a listen address that is not there yet is retried', async () => {
    const pending = [];
    const h = await hook({ host: () => '10.255.255.254', retryMs: 1000, timers: { setTimeout: fn => { pending.push(fn); return pending.length; }, clearTimeout() {} } });
    const status = await h.webhook.reconcile();
    assert.equal(status.state, 'error');
    assert.equal(status.code, 'EADDRNOTAVAIL');
    assert.equal(pending.length, 1);
    await h.webhook.stop('off');
});

test('media lines are ordinary announcements: a doorbell (urgent) goes ahead of them and may evict one', () => {
    let time = 100000;
    const announcements = new Announcements({ enabled: () => true, now: () => time, away: () => false, log: () => {}, synthesize: async () => new Uint8Array(44) });
    const offered = [];
    const original = announcements.offer.bind(announcements);
    announcements.offer = (text, options) => { offered.push(options); return original(text, options); };
    const delivery = new media.SpokenDelivery({ announcements, timers: { setTimeout: () => 0, clearTimeout() {} } });
    delivery.deliver({ source: 'radarr', kind: 'film', count: 1, text: 'An Example Film (2024) is ready to watch.' });
    assert.deepEqual(offered, [undefined], 'SpokenDelivery never asks for urgent');
    assert.equal(announcements.queue[0].urgent, undefined);
    announcements.offer('Someone is at the front door.', { urgent: true });
    assert.deepEqual(announcements.queue.map(item => Boolean(item.urgent)), [true, false]);
    // admitIn() still matches offer()'s five-second limit for ordinary lines.
    assert.ok(announcements.admitIn() > 0);
    time += announcements.admitIn();
    assert.equal(announcements.admitIn(), 0);
});
