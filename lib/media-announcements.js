/**
 * New-episode and new-film announcements from Sonarr and Radarr ("Connect → Webhook").
 *
 * Three separate parts (the wording does not depend on the listener). Lines go to the announcement
 * queue, so while Nodie is off screen they go out as a silent Sofa banner or wait, per the setting:
 *  - Formatting (pure): parseSonarr / parseRadarr turn a webhook body into an event, and
 *    episodeLine / filmLine turn events into one short plain British English line.
 *  - MediaBatcher: several episodes of one series within a short window become one line; recent
 *    ones are not announced twice. It hands each line to `deliver({ source, kind, text })`.
 *  - MediaWebhook: the optional, off-by-default HTTP listener (shared secret, rate limits, body cap).
 *
 * Titles come from external metadata. They are cleaned (control and format characters, markup,
 * length) and only ever spoken through TTS: never sent to the language model, memory or history.
 * Logs carry codes only (event type, outcome), never titles.
 */
const http = require('node:http');
const crypto = require('node:crypto');
const net = require('node:net');

const DEFAULT_PORT = 8798;
const MAX_BODY = 64 * 1024;
const BATCH_MS = 2 * 60000;
const RECENT_MS = 60 * 60000;
const TITLE_MAX = 80;
const MIN_SECRET = 16;
const SOURCES = { sonarr: 'Sonarr', radarr: 'Radarr' };
// Event types logged by name; anything else is logged as 'other' (the value is outside data).
const EVENT_TYPES = ['Download', 'Grab', 'Rename', 'Test', 'Health', 'HealthRestored', 'ApplicationUpdate', 'ManualInteractionRequired', 'SeriesAdd', 'SeriesDelete', 'EpisodeFileDelete', 'MovieAdded', 'MovieDelete', 'MovieFileDelete'];

/* ---------- Formatting (pure) ---------- */

/** A title fit to speak: no control/format characters, markup or brackets; at most 80 characters. */
function cleanTitle(value) {
    if (typeof value !== 'string') return '';
    let text = value.normalize('NFKC')
        .replace(/<[^>]*>/g, ' ')                       // HTML-ish tags
        .replace(/\p{Cf}/gu, '')                          // format (incl. bidi, zero-width): removed, so "Show\u2066X" is "ShowX"
        .replace(/[\p{Cc}\p{Co}\p{Cs}]/gu, ' ')           // control (incl. newlines), private use
        .replace(/[<>`*_#|\\{}[\]~^$]/g, ' ')            // markup characters
        .replace(/\s+/g, ' ').trim();
    if ([...text].length > TITLE_MAX) {
        const cut = [...text].slice(0, TITLE_MAX).join('');
        const space = cut.lastIndexOf(' ');
        text = (space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—(]+$/u, '');
    }
    return text;
}
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const smallInt = value => Number.isInteger(value) && value >= 0 && value <= 9999;
const eventCode = value => EVENT_TYPES.includes(value) ? value : 'other';

/**
 * A Sonarr (v3/v4) webhook body → { kind: 'episodes', series, episodes: [{ season, episode }] },
 * { kind: 'test' } or { ignored: code }. Only an import (eventType Download) that is not an upgrade.
 */
function parseSonarr(body) {
    if (!isObject(body) || typeof body.eventType !== 'string') return { ignored: 'invalid' };
    if (body.eventType === 'Test') return { kind: 'test', source: 'sonarr' };
    if (body.eventType !== 'Download') return { ignored: 'event-type' };
    if (body.isUpgrade === true) return { ignored: 'upgrade' };
    if (body.isUpgrade !== undefined && body.isUpgrade !== false) return { ignored: 'invalid' };
    const series = cleanTitle(body.series?.title);
    if (!isObject(body.series) || !series || !Array.isArray(body.episodes) || !body.episodes.length || body.episodes.length > 100) return { ignored: 'invalid' };
    const episodes = [];
    for (const item of body.episodes) {
        if (!isObject(item) || !smallInt(item.seasonNumber) || !smallInt(item.episodeNumber)) return { ignored: 'invalid' };
        episodes.push({ season: item.seasonNumber, episode: item.episodeNumber });
    }
    return { kind: 'episodes', source: 'sonarr', series, episodes };
}

/** A Radarr (v4/v5) webhook body → { kind: 'film', title, year }, { kind: 'test' } or { ignored: code }. */
function parseRadarr(body) {
    if (!isObject(body) || typeof body.eventType !== 'string') return { ignored: 'invalid' };
    if (body.eventType === 'Test') return { kind: 'test', source: 'radarr' };
    if (body.eventType !== 'Download') return { ignored: 'event-type' };
    if (body.isUpgrade === true) return { ignored: 'upgrade' };
    if (body.isUpgrade !== undefined && body.isUpgrade !== false) return { ignored: 'invalid' };
    const title = cleanTitle(body.movie?.title);
    if (!isObject(body.movie) || !title) return { ignored: 'invalid' };
    const year = Number.isInteger(body.movie.year) && body.movie.year >= 1870 && body.movie.year <= 2200 ? body.movie.year : null;
    return { kind: 'film', source: 'radarr', title, year };
}

const NUMBER_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
const countWord = count => NUMBER_WORDS[count] || String(count);

/** "A new episode of X is ready: series 2, episode 3." / "Three new episodes of X are ready." */
function episodeLine(series, episodes) {
    if (episodes.length === 1) {
        const { season, episode } = episodes[0];
        return season === 0 ? `A new special of ${series} is ready.` : `A new episode of ${series} is ready: series ${season}, episode ${episode}.`;
    }
    return `${countWord(episodes.length)} new episodes of ${series} are ready.`;
}
/** "Film (2024) is ready to watch." */
function filmLine(title, year) { return year ? `${title} (${year}) is ready to watch.` : `${title} is ready to watch.`; }
/** "Sonarr is connected." */
function testLine(source) { return `${SOURCES[source]} is connected.`; }

/* ---------- Batching (no I/O) ---------- */

/**
 * Episodes of one series arriving within `windowMs` of the first become one line; films go at once.
 * Anything announced in the last hour (same series episode, same film) is not announced again, which
 * also absorbs Sonarr sending both "On File Import" and "On Import Complete" for one import.
 */
class MediaBatcher {
    constructor({ deliver, log = () => {}, now = Date.now, windowMs = BATCH_MS, recentMs = RECENT_MS, timers = { setTimeout, clearTimeout } }) {
        Object.assign(this, { deliver, log, now, windowMs, recentMs, timers });
        this.pending = new Map(); // series key → { series, episodes: Map, timer }
        this.recent = new Map();  // key → time announced
    }
    seen(key) {
        const now = this.now();
        for (const [k, at] of this.recent) if (now - at >= this.recentMs) this.recent.delete(k);
        return this.recent.has(key);
    }
    add(event) {
        if (event.kind === 'film') {
            const key = `film:${event.title.toLowerCase()}:${event.year || ''}`;
            if (this.seen(key)) { this.log('duplicate'); return false; }
            this.recent.set(key, this.now());
            this.emit({ source: 'radarr', kind: 'film', count: 1, text: filmLine(event.title, event.year) });
            return true;
        }
        if (event.kind !== 'episodes') return false;
        const seriesKey = event.series.toLowerCase();
        let batch = this.pending.get(seriesKey);
        let added = 0;
        for (const { season, episode } of event.episodes) {
            const key = `episode:${seriesKey}:${season}:${episode}`;
            if (this.seen(key) || batch?.episodes.has(key)) continue;
            if (!batch) {
                batch = { series: event.series, episodes: new Map() };
                batch.timer = this.timers.setTimeout(() => this.flush(seriesKey), this.windowMs);
                this.pending.set(seriesKey, batch);
            }
            batch.episodes.set(key, { season, episode });
            added++;
        }
        if (!added) this.log('duplicate');
        return added > 0;
    }
    flush(seriesKey) {
        const batch = this.pending.get(seriesKey);
        if (!batch) return;
        this.pending.delete(seriesKey);
        this.timers.clearTimeout(batch.timer);
        const now = this.now();
        for (const key of batch.episodes.keys()) this.recent.set(key, now);
        const episodes = [...batch.episodes.values()].sort((a, b) => a.season - b.season || a.episode - b.episode);
        this.emit({ source: 'sonarr', kind: 'episodes', count: episodes.length, text: episodeLine(batch.series, episodes) });
    }
    emit(item) { try { this.deliver(item); } catch { this.log('deliver-failed'); } }
    /** Drop batches not yet announced (the setting was turned off). */
    clear() { for (const batch of this.pending.values()) this.timers.clearTimeout(batch.timer); this.pending.clear(); }
}

/* ---------- Listener ---------- */

/** MEDIA_WEBHOOK_HOST: loopback (default) or a private IPv4 address such as the Docker bridge gateway. Never a wildcard or public address. */
function listenHost(value) {
    const host = typeof value === 'string' && value.trim() ? value.trim() : '127.0.0.1';
    if (host === 'localhost') return '127.0.0.1';
    if (host === '::1') return host;
    if (net.isIPv4(host)) {
        const [a, b] = host.split('.').map(Number);
        if (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return host;
    }
    throw new Error('MEDIA_WEBHOOK_HOST must be 127.0.0.1 or a private IPv4 address (for example the Docker bridge gateway)');
}
function listenPort(value) {
    if (value === undefined || value === null || value === '') return DEFAULT_PORT;
    // Plain decimal only: no 1e4, 0x2000, leading zeros, signs or spaces.
    const text = String(value);
    const port = /^[1-9]\d{3,4}$/.test(text) ? Number(text) : NaN;
    if (!(port >= 1024 && port <= 65535)) throw new Error('MEDIA_WEBHOOK_PORT must be 1024–65535');
    return port;
}
/** Constant-time comparison of two strings of any length (both hashed first). */
function sameSecret(given, secret) {
    if (typeof given !== 'string' || typeof secret !== 'string') return false;
    const a = crypto.createHash('sha256').update(given).digest(), b = crypto.createHash('sha256').update(secret).digest();
    return crypto.timingSafeEqual(a, b) && given.length === secret.length;
}
/** The secret from `X-Nodie-Secret`, or the password of HTTP Basic auth (any user name). */
function presentedSecret(headers) {
    if (typeof headers['x-nodie-secret'] === 'string') return headers['x-nodie-secret'];
    const match = /^Basic\s+([A-Za-z0-9+/=]{1,1024})$/i.exec(headers.authorization || '');
    if (!match) return null;
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    return colon < 0 ? null : decoded.slice(colon + 1);
}

/** A fixed-window counter: `limit` per `windowMs`. */
class Limit {
    constructor(limit, windowMs, now) { Object.assign(this, { limit, windowMs, now, start: -Infinity, count: 0 }); }
    take() {
        const now = this.now();
        if (now - this.start >= this.windowMs) { this.start = now; this.count = 0; }
        return ++this.count <= this.limit;
    }
    get exceeded() { return this.now() - this.start < this.windowMs && this.count >= this.limit; }
}

/** Wrong secrets per remote address: `limit` per `windowMs` each, at most `maxAddresses` remembered. */
class FailuresByAddress {
    constructor(limit, windowMs, now, maxAddresses = 256) { Object.assign(this, { limit, windowMs, now, maxAddresses, byAddress: new Map() }); }
    get(address) {
        let entry = this.byAddress.get(address);
        if (!entry) {
            if (this.byAddress.size >= this.maxAddresses) {
                for (const [key, limit] of this.byAddress) if (!limit.exceeded) this.byAddress.delete(key);
                // Still full of locked-out addresses: forget the oldest.
                if (this.byAddress.size >= this.maxAddresses) this.byAddress.delete(this.byAddress.keys().next().value);
            }
            entry = new Limit(this.limit, this.windowMs, this.now);
            this.byAddress.set(address, entry);
        }
        return entry;
    }
    exceeded(address) { return this.byAddress.get(address)?.exceeded ?? false; }
    take(address) { return this.get(address).take(); }
}

/**
 * The webhook listener. Runs only while `enabled()` and a secret of at least 16 characters is set.
 * POST /sonarr and POST /radarr, JSON, at most 64 KB, authenticated by the shared secret.
 * Each accepted event goes to the batcher; Test events are spoken ("Sonarr is connected.") only when
 * `wantsTest()` (Settings is open), otherwise just recorded in the status.
 */
class MediaWebhook {
    constructor({ enabled, secret, host, port, deliver, wantsTest = () => false, onStop = () => {}, log = () => {}, now = Date.now, retryMs = 60000, batcher, timers = { setTimeout, clearTimeout } }) {
        Object.assign(this, { enabled, secret, host, port, wantsTest, onStop, log, now, retryMs, timers });
        // accept() logs each outcome itself (duplicates included); the batcher only reports a failed hand-over.
        this.batcher = batcher || new MediaBatcher({ deliver, now, log: code => { if (code === 'deliver-failed') log('media.ignored', { code }); } });
        this.deliverNow = deliver;
        this.requests = new Limit(30, 60000, now);
        // Wrong secrets are limited per remote address, so they never lock out the right one.
        this.failures = new FailuresByAddress(5, 10 * 60000, now);
        this.state = { state: 'off' };
        this.last = null;
        this.lastTest = {};
    }
    /** For Settings: state, address and the last thing received (source and outcome, never titles). */
    status() { return { ...this.state, ...(this.last ? { last: { ...this.last } } : {}) }; }
    /** Start or stop to match the setting and configuration. Safe to call repeatedly. */
    async reconcile() {
        let address;
        try {
            if (!this.enabled()) return this.stop('off');
            const secret = this.secret();
            if (typeof secret !== 'string' || secret.length < MIN_SECRET) return this.stop('needs-secret');
            address = { host: listenHost(this.host()), port: listenPort(this.port()) };
        } catch { return this.stop('invalid-address'); }
        if (this.server && this.address?.host === address.host && this.address?.port === address.port) return this.status();
        await this.close();
        return this.listen(address);
    }
    listen(address) {
        this.timers.clearTimeout(this.retry); this.retry = null;
        // Node checks headersTimeout/requestTimeout only every connectionsCheckingInterval (default 30 s),
        // so check every second: otherwise eight idle sockets hold every slot for 30 s.
        const server = http.createServer({ maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 5000, connectionsCheckingInterval: 1000 }, (req, res) => this.handle(req, res));
        server.maxConnections = 8;
        server.keepAliveTimeout = 1000;
        this.server = server; this.address = address;
        return new Promise(resolve => {
            server.once('error', error => {
                if (this.server === server) { this.server = null; this.address = null; }
                const code = ['EADDRNOTAVAIL', 'EADDRINUSE', 'EACCES'].includes(error.code) ? error.code : 'listen-failed';
                this.state = { state: 'error', code, host: address.host, port: address.port };
                this.log('media.listen-failed', { code });
                // The Docker bridge address may appear only once Docker starts: try again later.
                this.retry = this.timers.setTimeout(() => { this.retry = null; this.reconcile().catch(() => {}); }, this.retryMs);
                this.retry?.unref?.();
                resolve(this.status());
            });
            server.listen(address.port, address.host, () => {
                this.state = { state: 'listening', host: address.host, port: address.port };
                this.log('media.listening', { code: address.host === '127.0.0.1' || address.host === '::1' ? 'loopback' : 'private' });
                resolve(this.status());
            });
        });
    }
    async stop(state) {
        this.batcher.clear();
        // Lines already waiting for the announcement queue are dropped too (the setting was turned off).
        try { this.onStop(); } catch { /* best effort */ }
        await this.close();
        this.state = { state };
        return this.status();
    }
    close() {
        this.timers.clearTimeout(this.retry); this.retry = null;
        const server = this.server;
        this.server = null; this.address = null;
        if (!server) return Promise.resolve();
        return new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); });
    }
    reply(res, status, code) {
        if (code) this.log(status < 300 ? 'media.ignored' : 'media.rejected', { code, status: String(status) });
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
        res.end(status < 300 ? 'ok\n' : `${http.STATUS_CODES[status] || 'error'}\n`);
    }
    handle(req, res) {
        const source = { '/sonarr': 'sonarr', '/radarr': 'radarr' }[(req.url || '').split('?')[0]];
        if (!source) { req.resume(); return this.reply(res, 404, 'not-found'); }
        if (req.method !== 'POST') { req.resume(); res.setHeader('Allow', 'POST'); return this.reply(res, 405, 'method'); }
        // The secret first: a wrong one counts against its own address only (five in ten minutes, then
        // 429), so nothing that can reach the port can lock out Sonarr/Radarr. The right one is limited
        // only by the overall 30 a minute, which wrong attempts do not use up.
        if (!sameSecret(presentedSecret(req.headers), this.secret())) {
            const address = req.socket.remoteAddress || 'unknown';
            req.resume();
            if (this.failures.exceeded(address)) return this.reply(res, 429, 'rate-limited');
            this.failures.take(address);
            return this.reply(res, 401, 'unauthorised');
        }
        if (!this.requests.take()) { req.resume(); return this.reply(res, 429, 'rate-limited'); }
        if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) { req.resume(); return this.reply(res, 415, 'content-type'); }
        const declared = Number(req.headers['content-length']);
        if (Number.isFinite(declared) && declared > MAX_BODY) { req.resume(); return this.reply(res, 413, 'too-large'); }
        const chunks = []; let size = 0, done = false;
        req.on('data', chunk => {
            if (done) return;
            size += chunk.length;
            if (size > MAX_BODY) { done = true; this.reply(res, 413, 'too-large'); req.destroy(); return; }
            chunks.push(chunk);
        });
        req.on('error', () => { done = true; });
        req.on('end', () => {
            if (done) return; done = true;
            let body;
            try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return this.reply(res, 400, 'invalid-json'); }
            this.accept(source, body);
            this.reply(res, 200);
        });
    }
    /** An authenticated body from `source`: parse, record and hand on. Returns the outcome code. */
    accept(source, body) {
        const event = (source === 'sonarr' ? parseSonarr : parseRadarr)(body);
        const type = eventCode(isObject(body) ? body.eventType : null);
        this.log('media.received', { code: source, status: type });
        let outcome;
        if (!this.enabled()) outcome = 'disabled';
        else if (event.ignored) outcome = event.ignored;
        else if (event.kind === 'test') outcome = this.test(source);
        else outcome = this.batcher.add(event) ? 'accepted' : 'duplicate';
        if (!['accepted', 'test-announced'].includes(outcome)) this.log('media.ignored', { code: outcome, status: type });
        this.last = { at: this.now(), source, outcome };
        return outcome;
    }
    test(source) {
        // Only when Settings is open (someone is setting it up), and once per source per ten minutes.
        if (!this.wantsTest()) return 'test';
        if (this.now() - (this.lastTest[source] ?? -Infinity) < 10 * 60000) return 'test';
        this.lastTest[source] = this.now();
        try { this.deliverNow({ source, kind: 'test', count: 0, text: testLine(source) }); } catch { return 'deliver-failed'; }
        return 'test-announced';
    }
}

/**
 * Delivery to the announcement queue (lib/announcements.js), spaced to its one-per-five-seconds
 * admission so a burst of lines is not dropped as rate-limited. At most `max` lines wait here.
 * The queue decides how each line goes out: spoken when she is on screen; while she is away, a
 * silent Sofa banner or held until she is back (Settings → When I'm off screen).
 */
class SpokenDelivery {
    constructor({ announcements, log = () => {}, max = 10, timers = { setTimeout, clearTimeout } }) {
        Object.assign(this, { announcements, log, max, timers });
        this.lines = [];
    }
    deliver(item) {
        if (this.lines.length >= this.max) { this.log('media.ignored', { code: 'queue-full' }); return; }
        this.lines.push(item);
        this.drain();
    }
    /** Drop lines not yet handed to the queue (the setting was turned off). */
    clear() {
        this.lines = [];
        if (this.timer) { this.timers.clearTimeout(this.timer); this.timer = null; }
    }
    drain() {
        if (this.timer || !this.lines.length) return;
        const wait = this.announcements.admitIn();
        if (wait > 0) { this.timer = this.timers.setTimeout(() => { this.timer = null; this.drain(); }, wait + 50); this.timer?.unref?.(); return; }
        const item = this.lines.shift();
        let offered = false;
        try { offered = this.announcements.offer(item.text); } catch { offered = false; }
        this.log(offered ? 'media.announced' : 'media.ignored', { code: offered ? item.kind : 'not-queued', count: item.count });
        this.drain();
    }
}

module.exports = { cleanTitle, countWord, parseSonarr, parseRadarr, episodeLine, filmLine, testLine, MediaBatcher, MediaWebhook, SpokenDelivery, listenHost, listenPort, sameSecret, presentedSecret, MAX_BODY, BATCH_MS, DEFAULT_PORT, MIN_SECRET };
