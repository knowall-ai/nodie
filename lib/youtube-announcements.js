/**
 * New-video announcements from YouTube channels the family follows. No API key: each channel's
 * public feed (https://www.youtube.com/feeds/videos.xml?channel_id=UC…) is read about every
 * 30 minutes, with jitter.
 *
 * Like lib/media-announcements.js, formatting is separate from delivery: parseFeed and videoLine
 * are pure, and the poller hands `{ source: 'youtube', kind: 'videos', count, text }` to `deliver`
 * (SpokenDelivery, then the announcement queue: spoken when she is on screen; while she is away a
 * silent Sofa banner or held, per the setting). Lines are at most 140 characters so they fit a banner.
 *
 * Scheduled premieres and upcoming live streams are listed in the feed before they can be watched.
 * An entry with no views yet (media:statistics views="0") or dated in the future is left unseen and
 * looked at again next check, so it is announced once it has views, within the usual 48 hours. The
 * feed has no explicit "upcoming" flag, so a brand-new upload with no views yet is announced a
 * check (about 30 minutes) later, and a premiere still at no views after 48 hours is never announced.
 *
 * Titles and channel names come from YouTube. They are cleaned (cleanTitle) and only spoken; never
 * sent to the language model, memory or history. Logs carry codes and counts only, never titles or
 * channels. Only videos published after a channel was added are announced, so adding a channel
 * never reads out its back catalogue.
 */
const { cleanTitle, countWord } = require('./media-announcements');

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const HANDLE = /^@[A-Za-z0-9._-]{3,30}$/;
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com'];
const feedUrl = id => `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`;
const MAX_CHANNELS = 30;
const MAX_FEED = 1024 * 1024;
const MAX_LINE = 140;
const INTERVAL_MS = 30 * 60000;
const JITTER_MS = 5 * 60000;
const FIRST_MS = 60000;
// However long announcements were off, a video older than this is never announced.
const MAX_AGE_MS = 48 * 3600000;
const SEEN_PER_CHANNEL = 100;

class YouTubeError extends Error { constructor(code, message) { super(message); this.code = code; } }

/* ---------- Input ---------- */

/**
 * A channel link (youtube.com/channel/UC…) or channel ID → { id }. Throws a plain-English error otherwise.
 * @handles are refused with a hint: looking one up means loading the channel page, and in the UK and EU
 * YouTube answers that with a cookie-consent redirect, so it cannot be done reliably without an API key.
 */
const HANDLE_HINT = "Nodie can't look up @names. On the channel's page choose About (or the channel description) → Share channel → Copy channel ID, and paste that here.";
function parseChannelInput(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text || text.length > 200) throw new YouTubeError('invalid-input', 'Enter a channel link or channel ID.');
    if (CHANNEL_ID.test(text)) return { id: text };
    if (HANDLE.test(text)) throw new YouTubeError('handle', HANDLE_HINT);
    let url;
    try { url = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`); } catch { url = null; }
    if (url && ['https:', 'http:'].includes(url.protocol) && HOSTS.includes(url.hostname.toLowerCase())) {
        const [first, second] = url.pathname.split('/').filter(Boolean);
        if (first === 'channel' && CHANNEL_ID.test(second || '')) return { id: second };
        if (first?.startsWith('@')) throw new YouTubeError('handle', HANDLE_HINT);
    }
    throw new YouTubeError('invalid-input', 'That is not a YouTube channel. Use a link like youtube.com/channel/UC… or the channel ID.');
}

/* ---------- Fetching ---------- */

/** GET with no redirects, a timeout and a size cap. Returns the body as text. */
async function fetchText(fetch, url, { max, timeoutMs = 10000, accept }) {
    let response;
    try { response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { Accept: accept } }); }
    catch (error) { throw error?.name === 'TimeoutError' || error?.name === 'AbortError' ? new YouTubeError('timeout', 'YouTube took too long to answer. Try again in a minute.') : new YouTubeError('network', 'YouTube could not be reached.'); }
    if (response.status === 404) throw new YouTubeError('not-found', 'YouTube does not know that channel.');
    if (response.status !== 200) throw new YouTubeError('http', 'YouTube did not answer properly.');
    if (Number(response.headers?.get?.('content-length')) > max) throw new YouTubeError('too-large', 'YouTube sent too much.');
    const chunks = []; let size = 0;
    try {
        const reader = response.body.getReader();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.byteLength;
            if (size > max) { await reader.cancel().catch(() => {}); throw new YouTubeError('too-large', 'YouTube sent too much.'); }
            chunks.push(Buffer.from(value));
        }
    } catch (error) {
        // The timeout also covers reading the body: an abort or a dropped stream gets a code and a plain message.
        if (error instanceof YouTubeError) throw error;
        throw error?.name === 'TimeoutError' || error?.name === 'AbortError'
            ? new YouTubeError('timeout', 'YouTube took too long to answer. Try again in a minute.')
            : new YouTubeError('network', 'YouTube could not be reached.');
    }
    return Buffer.concat(chunks).toString('utf8');
}

/* ---------- Feed parsing (pure) ---------- */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decode(text) {
    return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,4});/gi, (whole, name) => {
        if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole;
        const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
    });
}
const field = (xml, tag) => { const match = new RegExp(`<${tag}>([^<]{0,1000})</${tag}>`).exec(xml); return match ? decode(match[1]) : null; };

/** The text between `open` and the next `close` after it, or null; indexOf only, so linear. */
function between(text, open, close, from = 0) {
    const start = text.indexOf(open, from);
    if (start < 0) return null;
    const end = text.indexOf(close, start + open.length);
    return end < 0 ? null : { body: text.slice(start + open.length, end), next: end + close.length };
}
/** The first `<feed …>` start tag, or null. Only that tag is examined, so repeated "<feed " cannot slow it down. */
function feedTag(xml) {
    for (let at = xml.indexOf('<feed'); at >= 0; at = xml.indexOf('<feed', at + 5)) {
        if (!/[\s>]/.test(xml[at + 5] || '')) continue;
        const end = xml.indexOf('>', at);
        return end < 0 || end - at > 4096 ? null : xml.slice(at, end + 1);
    }
    return null;
}

/**
 * A channel feed (Atom) → { channel, entries: [{ id, title, published, short, views }] }. Reads only
 * the channel name and each entry's video ID, title, published time, link (to spot Shorts) and view
 * count (null when absent). Refuses DOCTYPE/ENTITY declarations and anything that is not an Atom
 * feed; skips malformed entries. The input is remote (up to 1 MB) and this runs in the main process,
 * so it scans with indexOf and bounded patterns only: no regex that rescans the rest of the input.
 */
function parseFeed(xml) {
    const invalid = () => new YouTubeError('invalid-feed', 'That is not a YouTube channel feed.');
    if (typeof xml !== 'string' || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw invalid();
    if (!feedTag(xml)?.includes('xmlns="http://www.w3.org/2005/Atom"')) throw invalid();
    const firstEntry = xml.indexOf('<entry>');
    const head = firstEntry < 0 ? xml : xml.slice(0, firstEntry);
    const channel = cleanTitle(field(between(head, '<author>', '</author>')?.body || '', 'name') ?? field(head, 'title') ?? '');
    if (!channel) throw invalid();
    const entries = [];
    for (let from = firstEntry, entry; from >= 0 && entries.length < 50; from = entry.next) {
        // An <entry> with no closing tag ends the feed.
        entry = between(xml, '<entry>', '</entry>', from);
        if (!entry) break;
        const body = entry.body;
        const id = field(body, 'yt:videoId');
        const title = cleanTitle(field(body, 'title') ?? '');
        const published = Date.parse(field(body, 'published') ?? '');
        const link = /<link\s+rel="alternate"\s+href="([^"]{1,300})"/.exec(body)?.[1] || '';
        const views = /<media:statistics views="(\d{1,15})"/.exec(body)?.[1];
        if (!id || !VIDEO_ID.test(id) || !title || !Number.isFinite(published)) continue;
        entries.push({ id, title, published, short: /^https:\/\/(www\.)?youtube\.com\/shorts\//.test(decode(link)), views: views === undefined ? null : Number(views) });
    }
    return { channel, entries };
}
/** Listed but not watchable yet (a scheduled premiere or upcoming stream): no views, or dated in the future. */
const upcoming = (entry, now) => entry.views === 0 || entry.published > now;

/* ---------- Wording (pure) ---------- */

const fit = (text, max) => {
    const chars = [...text];
    if (chars.length <= max) return text;
    const cut = chars.slice(0, max).join(''), space = cut.lastIndexOf(' ');
    return (space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—(]+$/u, '');
};
const sentence = text => /[.!?]$/.test(text) ? text : `${text}.`;
const names = list => list.length === 1 ? list[0] : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;

/**
 * One line, at most 140 characters, for everything new in one check:
 *  "New video from <Channel>: <Title>." / "Three new videos from <Channel>." /
 *  "Four new videos, from A and B." / "Seven new videos, from A, B and 3 more channels."
 * `found` is [{ channel, titles: [...] }] in the order the channels were checked.
 */
function videoLine(found) {
    const groups = found.filter(group => group.titles.length);
    const total = groups.reduce((sum, group) => sum + group.titles.length, 0);
    if (!total) return null;
    if (total === 1) {
        const channel = fit(groups[0].channel, 40);
        const prefix = `New video from ${channel}: `;
        return prefix + sentence(fit(groups[0].titles[0], MAX_LINE - [...prefix].length - 1));
    }
    if (groups.length === 1) return `${countWord(total)} new videos from ${fit(groups[0].channel, 80)}.`;
    const lead = `${countWord(total)} new videos, from `;
    for (let shown = Math.min(groups.length, 3); shown >= 1; shown--) {
        const listed = groups.slice(0, shown).map(group => fit(group.channel, 30));
        const more = groups.length - shown;
        const text = `${lead}${more ? `${listed.join(', ')} and ${more} more channel${more === 1 ? '' : 's'}` : names(listed)}.`;
        if ([...text].length <= MAX_LINE) return text;
    }
    return `${countWord(total)} new videos, from ${groups.length} channels.`;
}

/* ---------- Channels and polling ---------- */

const validChannel = item => item && typeof item === 'object' && CHANNEL_ID.test(item.id) && typeof item.name === 'string' && typeof item.enabled === 'boolean' && Number.isFinite(item.addedAt);

/**
 * The followed channels (stored in Nodie's settings store: not secret) and the poller.
 * store: get(key) / set(key, value) — 'youtubeChannels' [{ id, name, enabled, addedAt }] and
 * 'youtubeSeen' { [channelId]: [videoId, …] }.
 */
class YouTubeAnnouncer {
    constructor({ enabled, skipShorts = () => true, store, fetch = globalThis.fetch, deliver, log = () => {}, now = Date.now, random = Math.random, timers = { setTimeout, clearTimeout }, intervalMs = INTERVAL_MS, jitterMs = JITTER_MS, firstMs = FIRST_MS }) {
        Object.assign(this, { enabled, skipShorts, store, fetch, deliver, log, now, random, timers, intervalMs, jitterMs, firstMs });
        this.timer = null; this.polling = null; this.lastCheck = null;
    }
    channels() { const list = this.store.get('youtubeChannels'); return Array.isArray(list) ? list.filter(validChannel).slice(0, MAX_CHANNELS) : []; }
    seen() { const seen = this.store.get('youtubeSeen'); return seen && typeof seen === 'object' && !Array.isArray(seen) ? seen : {}; }
    /** For Settings → Connections: counts only, never channel names or ids. */
    health() { return { enabled: Boolean(this.enabled()), following: this.channels().some(channel => channel.enabled), lastCheck: this.lastCheck, checked: this.lastChecked || 0, failed: this.lastFailed || 0 }; }
    /** For Settings: the channels (names are shown there, to the family) and when they were last checked. */
    list() { return { channels: this.channels().map(({ id, name, enabled }) => ({ id, name, enabled })), lastCheck: this.lastCheck, polling: Boolean(this.timer || this.polling) }; }
    async add(input) {
        const parsed = parseChannelInput(input);
        const channels = this.channels();
        if (channels.length >= MAX_CHANNELS) throw new YouTubeError('too-many', `Nodie can follow up to ${MAX_CHANNELS} channels.`);
        const id = parsed.id;
        if (channels.some(channel => channel.id === id)) throw new YouTubeError('duplicate', 'That channel is already on the list.');
        const feed = parseFeed(await fetchText(this.fetch, feedUrl(id), { max: MAX_FEED, accept: 'application/atom+xml' }));
        // Everything already there counts as seen: only videos published from now on are announced.
        this.store.set('youtubeSeen', { ...this.seen(), [id]: feed.entries.map(entry => entry.id).slice(0, SEEN_PER_CHANNEL) });
        this.store.set('youtubeChannels', [...this.channels(), { id, name: feed.channel, enabled: true, addedAt: this.now() }]);
        this.log('youtube.channel-added', { count: this.channels().length });
        this.reconcile();
        return this.list();
    }
    remove(id) {
        const channels = this.channels();
        if (!channels.some(channel => channel.id === id)) throw new YouTubeError('unknown', 'That channel is not on the list.');
        this.store.set('youtubeChannels', channels.filter(channel => channel.id !== id));
        const seen = this.seen(); delete seen[id]; this.store.set('youtubeSeen', seen);
        this.log('youtube.channel-removed', { count: channels.length - 1 });
        return this.list();
    }
    setEnabled(id, enabled) {
        if (typeof enabled !== 'boolean') throw new YouTubeError('invalid-input', 'Invalid setting.');
        const channels = this.channels();
        if (!channels.some(channel => channel.id === id)) throw new YouTubeError('unknown', 'That channel is not on the list.');
        this.store.set('youtubeChannels', channels.map(channel => channel.id === id ? { ...channel, enabled } : channel));
        return this.list();
    }
    /** Poll while the setting is on and a channel is followed; otherwise stop. */
    reconcile() {
        const wanted = this.enabled() && this.channels().some(channel => channel.enabled);
        if (!wanted) { this.timers.clearTimeout(this.timer); this.timer = null; return; }
        if (!this.timer && !this.polling) this.schedule(this.firstMs);
    }
    schedule(base) {
        this.timers.clearTimeout(this.timer);
        this.timer = this.timers.setTimeout(() => { this.timer = null; this.poll().catch(() => {}).finally(() => this.reconcileAfterPoll()); }, base + Math.floor(this.random() * this.jitterMs));
        this.timer?.unref?.();
    }
    reconcileAfterPoll() { if (this.enabled() && this.channels().some(channel => channel.enabled)) this.schedule(this.intervalMs); }
    stop() { this.timers.clearTimeout(this.timer); this.timer = null; }
    /** Check each followed channel once; announce what is new as one line. */
    poll() {
        if (this.polling) return this.polling;
        this.polling = (async () => {
            const found = [];
            let failures = 0, attempted = 0;
            for (const channel of this.channels().filter(item => item.enabled)) {
                if (!this.enabled()) break;
                attempted++;
                let feed;
                try { feed = parseFeed(await fetchText(this.fetch, feedUrl(channel.id), { max: MAX_FEED, accept: 'application/atom+xml' })); }
                catch (error) { failures++; this.log('youtube.failed', { code: error.code || 'unknown' }); continue; }
                // Removed or switched off while this check was running: drop its results (and do not
                // write its seen list back, which remove() deleted).
                if (!this.channels().some(item => item.id === channel.id && item.enabled)) { this.log('youtube.ignored', { code: 'channel-removed' }); continue; }
                const seenAll = this.seen(), seen = new Set(Array.isArray(seenAll[channel.id]) ? seenAll[channel.id] : []);
                const now = this.now(), since = Math.max(channel.addedAt, now - MAX_AGE_MS);
                // Premieres and upcoming streams wait (unseen) until they can be watched.
                const later = feed.entries.filter(entry => !seen.has(entry.id) && upcoming(entry, now));
                if (later.length) this.log('youtube.ignored', { code: 'upcoming', count: later.length });
                const fresh = feed.entries.filter(entry => !seen.has(entry.id) && !upcoming(entry, now) && entry.published > since);
                const shown = fresh.filter(entry => !(entry.short && this.skipShorts()));
                if (fresh.length - shown.length) this.log('youtube.ignored', { code: 'short', count: fresh.length - shown.length });
                // Remember every entry the feed listed, so nothing is announced twice.
                const waiting = new Set(later.map(entry => entry.id));
                this.store.set('youtubeSeen', { ...this.seen(), [channel.id]: [...new Set([...feed.entries.filter(entry => !waiting.has(entry.id)).map(entry => entry.id), ...seen])].slice(0, SEEN_PER_CHANNEL) });
                if (shown.length) found.push({ channel: channel.name, titles: shown.sort((a, b) => a.published - b.published).map(entry => entry.title) });
            }
            this.lastCheck = this.now();
            this.lastChecked = attempted; this.lastFailed = failures;
            const count = found.reduce((sum, group) => sum + group.titles.length, 0);
            this.log('youtube.checked', { count, ...(failures ? { code: 'some-failed' } : {}) });
            if (count && this.enabled()) {
                const text = videoLine(found);
                try { this.deliver({ source: 'youtube', kind: 'videos', count, text }); } catch { this.log('youtube.failed', { code: 'deliver-failed' }); }
            }
            return count;
        })().finally(() => { this.polling = null; });
        return this.polling;
    }
}

module.exports = { parseChannelInput, fetchText, parseFeed, videoLine, YouTubeAnnouncer, YouTubeError, feedUrl, MAX_CHANNELS, MAX_FEED, MAX_LINE, INTERVAL_MS, JITTER_MS };
