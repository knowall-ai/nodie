/**
 * Calendar worker thread: parses and expands ICS feeds off the main thread, so a feed that makes
 * ical.js loop forever can be killed (FeedWorker in calendar-core.cjs terminates this thread at a
 * hard deadline). Parsed feeds are kept by content hash, so an unchanged feed is parsed once.
 * Messages carry feed text and results only; never the feed address.
 */
const { parentPort } = require('node:worker_threads');
const { parseFeed, expand } = require('./calendar-expand.cjs');

const MAX_FEEDS = 16;
const feeds = new Map(); // sha256(text) → parsed feed, least recently used first

function feedFor(key, text) {
    let feed = feeds.get(key);
    if (feed) { feeds.delete(key); feeds.set(key, feed); return feed; }
    feed = parseFeed(text);
    feeds.set(key, feed);
    while (feeds.size > MAX_FEEDS) feeds.delete(feeds.keys().next().value);
    return feed;
}

parentPort.on('message', message => {
    const { id, op, key, text } = message;
    try {
        const feed = feedFor(key, text);
        if (op === 'count') { parentPort.postMessage({ id, count: feed.count, skipped: feed.skipped }); return; }
        const result = expand(feed, message.calendar, message.from, message.to, message.timeZone, { deadlineAt: message.deadlineAt });
        parentPort.postMessage({ id, ...result });
    } catch (error) {
        parentPort.postMessage({ id, error: typeof error?.code === 'string' ? error.code : 'invalid-response' });
    }
});
