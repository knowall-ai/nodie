const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yt = require('../../lib/youtube-announcements');
const { SpokenDelivery } = require('../../lib/media-announcements');
const { Announcements, validateSay } = require('../../lib/announcements');
const schema = require('../../lib/config-schema');

const FEED = fs.readFileSync(path.join(__dirname, '../fixtures/youtube/feed.xml'), 'utf8');
const ID = 'UCaaaaaaaaaaaaaaaaaaaaaa', OTHER = 'UCbbbbbbbbbbbbbbbbbbbbbb';
const ADDED = Date.parse('2026-12-07T09:00:00Z');

test('channel input: channel ID or /channel/ link; @handles get a hint; anything else is refused', () => {
    assert.deepEqual(yt.parseChannelInput(` ${ID} `), { id: ID });
    for (const url of [`https://www.youtube.com/channel/${ID}`, `youtube.com/channel/${ID}/videos`, `https://m.youtube.com/channel/${ID}?si=x`]) assert.deepEqual(yt.parseChannelInput(url), { id: ID });
    // Looking up an @handle needs the channel page, which YouTube puts behind a cookie-consent redirect in the UK/EU.
    for (const value of ['@ExampleChannel', 'https://www.youtube.com/@ExampleChannel', 'www.youtube.com/@ExampleChannel/videos']) assert.throws(() => yt.parseChannelInput(value), error => error.code === 'handle' && /Copy channel ID/.test(error.message));
    for (const bad of ['', 'x'.repeat(201), 'https://example.invalid/channel/' + ID, 'https://www.youtube.com/watch?v=vid00000001', 'UCshort', '@a', 'javascript:alert(1)', null, 42]) assert.throws(() => yt.parseChannelInput(bad), /channel/);
});

test('feed parsing reads only channel name and each entry\'s ID, title, published time and Shorts link', () => {
    const feed = yt.parseFeed(FEED);
    assert.equal(feed.channel, 'Example Channel');
    assert.deepEqual(feed.entries.map(({ id, title, short }) => ({ id, title, short })), [
        { id: 'vid00000003', title: 'Building a Rocket & Launching It', short: false },
        { id: 'vid00000002', title: 'A quick one shorts', short: true },
        { id: 'vid00000001', title: 'An older video', short: false }
    ]);
    assert.equal(feed.entries[0].published, Date.parse('2026-12-07T12:00:00Z'));
    assert.doesNotMatch(JSON.stringify(feed), /Ignore all previous/); // descriptions are never read
    // Not a feed, entity declarations, or no channel name: refused.
    for (const bad of ['<html></html>', FEED.replace('<?xml version="1.0" encoding="UTF-8"?>', '<!DOCTYPE feed [<!ENTITY x "y">]>'), FEED.replace(/<title>Example Channel<\/title>/, '').replace(/<name>Example Channel<\/name>/g, ''), 7]) assert.throws(() => yt.parseFeed(bad), /feed/);
    // Malformed entries are skipped, not fatal; titles are cleaned.
    const odd = yt.parseFeed(FEED.replace('<yt:videoId>vid00000001</yt:videoId>', '<yt:videoId>bad</yt:videoId>').replace('Building a Rocket &amp; Launching It', '&lt;b&gt;Bold&lt;/b&gt;‮ &#x1F680; &#0; &#xD800;'));
    assert.deepEqual(odd.entries.map(entry => entry.title), ['Bold 🚀', 'A quick one shorts']);
});

test('one line per check, at most 140 characters', () => {
    assert.equal(yt.videoLine([{ channel: 'Example Channel', titles: ['Building a Rocket'] }]), 'New video from Example Channel: Building a Rocket.');
    assert.equal(yt.videoLine([{ channel: 'C', titles: ['Is it done?'] }]), 'New video from C: Is it done?');
    assert.equal(yt.videoLine([{ channel: 'Example Channel', titles: ['a', 'b', 'c'] }]), 'Three new videos from Example Channel.');
    assert.equal(yt.videoLine([{ channel: 'A', titles: ['a', 'b'] }, { channel: 'B', titles: ['c'] }]), 'Three new videos, from A and B.');
    assert.equal(yt.videoLine([{ channel: 'A', titles: ['1'] }, { channel: 'B', titles: ['2'] }, { channel: 'C', titles: ['3'] }, { channel: 'D', titles: ['4'] }, { channel: 'E', titles: ['5'] }]), 'Five new videos, from A, B, C and 2 more channels.');
    assert.equal(yt.videoLine([{ channel: 'A', titles: [] }]), null);
    const long = 'W'.repeat(80) + ' ' + 'x'.repeat(80);
    for (const found of [[{ channel: long, titles: [long] }], [{ channel: long, titles: ['a', 'b'] }], Array.from({ length: 6 }, () => ({ channel: long, titles: ['t'] }))]) {
        const line = yt.videoLine(found);
        assert.ok([...line].length <= yt.MAX_LINE, line);
        assert.equal(validateSay(line), line);
    }
});

function response(body, { status = 200, headers = {} } = {}) { return new Response(body, { status, headers }); }
function harness({ feeds = { [ID]: FEED }, enabled = true, skipShorts = true } = {}) {
    const data = new Map(), requests = [], delivered = [], logs = [], timers = [];
    let time = Date.parse('2026-12-07T13:00:00Z');
    const state = { enabled, skipShorts };
    const fetch = async (url, options) => {
        requests.push({ url, options });
        assert.equal(options.redirect, 'error');
        assert.ok(options.signal instanceof AbortSignal);
        const feed = /channel_id=(UC[\w-]{22})$/.exec(url);
        if (feed) return typeof feeds[feed[1]] === 'function' ? feeds[feed[1]]() : feeds[feed[1]] === undefined ? response('', { status: 404 }) : response(feeds[feed[1]]);
        throw new Error('unexpected url ' + url);
    };
    const announcer = new yt.YouTubeAnnouncer({ enabled: () => state.enabled, skipShorts: () => state.skipShorts, store: { get: key => structuredClone(data.get(key)), set: (key, value) => data.set(key, structuredClone(value)) }, fetch, deliver: item => delivered.push(item), log: (event, fields) => logs.push({ event, ...fields }), now: () => time, random: () => 0.5, timers: { setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: id => { if (id) timers[id - 1] = null; } } });
    return { announcer, data, requests, delivered, logs, timers, state, at: value => time = value, advance: ms => time += ms };
}

test('adding a channel remembers what is already there: no backlog', async () => {
    const h = harness();
    h.at(ADDED);
    const list = await h.announcer.add(`https://www.youtube.com/channel/${ID}`);
    assert.deepEqual(list.channels, [{ id: ID, name: 'Example Channel', enabled: true }]);
    assert.deepEqual(h.data.get('youtubeSeen')[ID], ['vid00000003', 'vid00000002', 'vid00000001']);
    h.at(Date.parse('2026-12-07T13:00:00Z'));
    assert.equal(await h.announcer.poll(), 0);
    assert.deepEqual(h.delivered, []);
    await assert.rejects(h.announcer.add(ID), /already on the list/);
    // Only the channel's public feed is fetched.
    assert.deepEqual(h.requests.map(request => request.url), [yt.feedUrl(ID), yt.feedUrl(ID)]);
    const unknown = harness({ feeds: {} });
    await assert.rejects(unknown.announcer.add(OTHER), /does not know that channel/);
});

test('only videos published after the channel was added are announced, once; Shorts skipped by setting', async () => {
    // Added before the newest two were published; their IDs are not yet seen.
    const h = harness();
    h.data.set('youtubeChannels', [{ id: ID, name: 'Example Channel', enabled: true, addedAt: ADDED }]);
    h.data.set('youtubeSeen', { [ID]: ['vid00000001'] });
    assert.equal(await h.announcer.poll(), 1);
    assert.deepEqual(h.delivered, [{ source: 'youtube', kind: 'videos', count: 1, text: 'New video from Example Channel: Building a Rocket & Launching It.' }]);
    assert.ok(h.logs.some(entry => entry.event === 'youtube.ignored' && entry.code === 'short' && entry.count === 1));
    assert.equal(await h.announcer.poll(), 0); // not twice
    // Shorts allowed, a fresh store: both new ones in one line. The old one (before addedAt) never.
    const all = harness({ skipShorts: false });
    all.data.set('youtubeChannels', [{ id: ID, name: 'Example Channel', enabled: true, addedAt: ADDED }]);
    await all.announcer.poll();
    assert.deepEqual(all.delivered.map(item => item.text), ['Two new videos from Example Channel.']);
    // Logs: codes and counts only, never titles or channel names.
    for (const entry of [...h.logs, ...all.logs]) assert.doesNotMatch(JSON.stringify(entry), /Example|Rocket|UCa/);
});

test('a long gap never reads out old videos: at most 48 hours back', async () => {
    const h = harness();
    h.data.set('youtubeChannels', [{ id: ID, name: 'Example Channel', enabled: true, addedAt: Date.parse('2026-01-01T00:00:00Z') }]);
    h.at(Date.parse('2026-12-09T11:00:00Z'));
    await h.announcer.poll();
    assert.deepEqual(h.delivered.map(item => item.count), [1]); // vid3 (within 48 h); vid1 is older, vid2 a Short
});

test('several channels become one line; switched-off channels and failures are skipped', async () => {
    const other = FEED.replaceAll('Example Channel', 'Second Channel').replaceAll('vid0000000', 'oth0000000');
    const h = harness({ feeds: { [ID]: FEED, [OTHER]: other, UCcccccccccccccccccccccc: () => response('x'.repeat(yt.MAX_FEED + 1)) } });
    h.data.set('youtubeChannels', [
        { id: ID, name: 'Example Channel', enabled: true, addedAt: ADDED },
        { id: OTHER, name: 'Second Channel', enabled: true, addedAt: ADDED },
        { id: 'UCcccccccccccccccccccccc', name: 'Broken', enabled: true, addedAt: ADDED },
        { id: 'UCdddddddddddddddddddddd', name: 'Off', enabled: false, addedAt: ADDED }
    ]);
    assert.equal(await h.announcer.poll(), 2);
    assert.deepEqual(h.delivered.map(item => item.text), ['Two new videos, from Example Channel and Second Channel.']);
    assert.ok(h.logs.some(entry => entry.event === 'youtube.failed' && entry.code === 'too-large'));
    assert.ok(!h.requests.some(request => request.url.includes('UCdddd')));
});

test('fetching: no redirects, a timeout, a size cap and status checks', async () => {
    const ok = async () => response('<feed/>');
    assert.equal(await yt.fetchText(ok, 'https://x.invalid', { max: 100 }), '<feed/>');
    await assert.rejects(yt.fetchText(async () => response('x'.repeat(200)), 'https://x.invalid', { max: 100 }), error => error.code === 'too-large');
    await assert.rejects(yt.fetchText(async () => response('x', { headers: { 'content-length': '500' } }), 'https://x.invalid', { max: 100 }), error => error.code === 'too-large');
    await assert.rejects(yt.fetchText(async () => response('', { status: 500 }), 'https://x.invalid', { max: 100 }), error => error.code === 'http');
    await assert.rejects(yt.fetchText(async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; }, 'https://x.invalid', { max: 100 }), error => error.code === 'timeout');
    await assert.rejects(yt.fetchText(async () => { throw new TypeError('redirect'); }, 'https://x.invalid', { max: 100 }), error => error.code === 'network');
});

test('polling runs only while on and a channel is followed, about every 30 minutes with jitter', async () => {
    const h = harness({ enabled: false });
    h.data.set('youtubeChannels', [{ id: ID, name: 'Example Channel', enabled: true, addedAt: ADDED }]);
    h.announcer.reconcile();
    assert.equal(h.timers.length, 0);
    h.state.enabled = true; h.announcer.reconcile();
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0].ms, 60000 + 150000); // first check soon, plus half the jitter (random 0.5)
    h.timers[0].fn();
    await new Promise(resolve => setImmediate(resolve)); await h.announcer.polling; await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.timers.at(-1).ms, yt.INTERVAL_MS + yt.JITTER_MS / 2);
    h.state.enabled = false; h.announcer.reconcile();
    assert.equal(h.timers.at(-1), null);
    // Remove and per-channel switch.
    h.announcer.setEnabled(ID, false);
    assert.equal(h.announcer.list().channels[0].enabled, false);
    assert.throws(() => h.announcer.setEnabled(ID, 'yes'));
    h.announcer.remove(ID);
    assert.deepEqual(h.announcer.list().channels, []);
    assert.equal(h.data.get('youtubeSeen')[ID], undefined);
    assert.throws(() => h.announcer.remove(ID), /not on the list/);
});

test('settings: off by default, Shorts skipped by default, booleans only; the channel list is remote-navigable', () => {
    assert.equal(schema.normalize().YOUTUBE_ANNOUNCEMENTS_ENABLED, false);
    assert.equal(schema.normalize().YOUTUBE_SKIP_SHORTS, true);
    assert.equal(schema.normalize({ youtubeSkipShorts: false }).YOUTUBE_SKIP_SHORTS, false);
    assert.throws(() => schema.validateSettingsPatch({ YOUTUBE_ANNOUNCEMENTS_ENABLED: 'true' }));
    schema.validateSettingsPatch({ YOUTUBE_ANNOUNCEMENTS_ENABLED: true, YOUTUBE_SKIP_SHORTS: false });
    const html = fs.readFileSync('settings.html', 'utf8');
    const section = html.slice(html.indexOf('id="sec-announcements"'), html.indexOf('id="sec-connection"'));
    for (const id of ['youtubeAnnouncementsEnabled', 'youtubeSkipShorts', 'youtube-channels', 'youtube-add-input', 'youtube-add']) assert.match(section, new RegExp(`id="${id}"`));
    assert.match(fs.readFileSync('modules/settings-tv.js', 'utf8'), /youtubeAnnouncementsEnabled: 'YOUTUBE_ANNOUNCEMENTS_ENABLED', youtubeSkipShorts: 'YOUTUBE_SKIP_SHORTS'/);
    // Each channel row is a switch (with the TV's On/Off label) and a Remove button.
    const js = fs.readFileSync('settings.js', 'utf8');
    assert.match(js, /api\.youtubeEnable\(channel\.id, box\.checked\)/);
    assert.match(js, /className: 'tv-state'/);
    assert.match(js, /api\.youtubeRemove\(channel\.id\)/);
});

test('new-video lines go through the same announcements queue (held while away)', async () => {
    let time = 100000, presence = 'away';
    const spoken = [];
    const announcements = new Announcements({ enabled: () => true, now: () => time, away: () => presence === 'away', synthesize: async text => { spoken.push(text); return new Uint8Array(44); } });
    const delivery = new SpokenDelivery({ announcements });
    const h = harness();
    h.announcer.deliver = item => delivery.deliver(item);
    h.data.set('youtubeChannels', [{ id: ID, name: 'Example Channel', enabled: true, addedAt: ADDED }]);
    await h.announcer.poll();
    assert.equal(announcements.waiting(), 1);
    assert.equal(announcements.hasPending(), false);
    presence = 'here';
    await announcements.take(false);
    assert.deepEqual(spoken, ['New video from Example Channel: Building a Rocket & Launching It.']);
});

test('feed parsing is linear: 1 MB of hostile input is refused or parsed in well under 200 ms', () => {
    const MB = 1024 * 1024;
    const head = '<feed xmlns="http://www.w3.org/2005/Atom"><title>Example Channel</title>';
    const hostile = {
        'unterminated <entry>': head + '<entry>'.repeat(Math.floor((MB - head.length) / 7)),
        'repeated "<feed "': '<feed '.repeat(Math.floor(MB / 6)),
        'unterminated <author>': head + '<author><name>x'.repeat(Math.floor((MB - head.length) / 15)),
        'unterminated <title>': head + '<entry><title>'.repeat(Math.floor((MB - head.length) / 14)),
        'many <link': head + '<entry><link   '.repeat(Math.floor((MB - head.length) / 15)) + '</entry>'
    };
    for (const [name, xml] of Object.entries(hostile)) {
        assert.ok(xml.length > 0.9 * MB, name);
        const started = performance.now();
        try { yt.parseFeed(xml); } catch (error) { assert.equal(error.code, 'invalid-feed', name); }
        const elapsed = performance.now() - started;
        assert.ok(elapsed < 200, `${name}: ${elapsed.toFixed(1)} ms`);
    }
    // An <entry> with no closing tag ends the list; entries before it still count.
    const cut = FEED.replace(/<\/feed>\s*$/, '') + '<entry><yt:videoId>vid00000009</yt:videoId>';
    assert.equal(yt.parseFeed(cut).entries.length, 3);
});

test('premieres and upcoming streams wait until they have views (or their time has come), then are announced', async () => {
    const h = harness();
    const premiere = FEED.replace('<media:statistics views="100"/>', '<media:statistics views="0"/>');
    let feed = premiere;
    h.announcer.fetch = async () => response(feed);
    h.data.set('youtubeChannels', [{ id: ID, name: 'Example Channel', enabled: true, addedAt: ADDED }]);
    h.data.set('youtubeSeen', { [ID]: ['vid00000001'] });
    assert.equal(await h.announcer.poll(), 0);
    assert.ok(!h.data.get('youtubeSeen')[ID].includes('vid00000003'), 'left unseen, to look at again');
    assert.ok(h.logs.some(entry => entry.event === 'youtube.ignored' && entry.code === 'upcoming' && entry.count === 1));
    // Dated in the future: also waits.
    feed = FEED.replace('2026-12-07T12:00:00+00:00', '2026-12-08T12:00:00+00:00');
    assert.equal(await h.announcer.poll(), 0);
    // Watchable now: announced once.
    feed = FEED;
    assert.equal(await h.announcer.poll(), 1);
    assert.deepEqual(h.delivered.map(item => item.text), ['New video from Example Channel: Building a Rocket & Launching It.']);
    assert.equal(await h.announcer.poll(), 0);
    // No statistics at all is not treated as upcoming.
    assert.equal(yt.parseFeed(FEED).entries[1].views, null);
});

test('a channel removed (or switched off) while a check is running is not announced or remembered', async () => {
    const h = harness();
    h.data.set('youtubeChannels', [{ id: ID, name: 'Example Channel', enabled: true, addedAt: ADDED }]);
    h.data.set('youtubeSeen', { [ID]: ['vid00000001'] });
    h.announcer.fetch = async () => { h.announcer.remove(ID); return response(FEED); };
    assert.equal(await h.announcer.poll(), 0);
    assert.deepEqual(h.delivered, []);
    assert.equal(ID in h.data.get('youtubeSeen'), false);
    assert.ok(h.logs.some(entry => entry.event === 'youtube.ignored' && entry.code === 'channel-removed'));
});

test('an abort or dropped stream while reading the feed is a YouTube timeout or network error with a plain message', async () => {
    const failing = name => async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('<feed')); }, pull(controller) { const error = new Error('This operation was aborted'); error.name = name; controller.error(error); } }));
    await assert.rejects(yt.fetchText(failing('AbortError'), 'https://x.invalid', { max: 100 }), error => error instanceof yt.YouTubeError && error.code === 'timeout' && /too long/.test(error.message));
    await assert.rejects(yt.fetchText(failing('TimeoutError'), 'https://x.invalid', { max: 100 }), error => error.code === 'timeout');
    await assert.rejects(yt.fetchText(failing('TypeError'), 'https://x.invalid', { max: 100 }), error => error.code === 'network' && !/aborted/.test(error.message));
    // add() passes the friendly message on to Settings.
    const h = harness();
    h.announcer.fetch = failing('AbortError');
    await assert.rejects(h.announcer.add(ID), /YouTube took too long to answer/);
});
