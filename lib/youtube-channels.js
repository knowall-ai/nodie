/**
 * The YouTube channels Nodie announces new videos from, as Settings → Google account sees them.
 *
 * Same store key and shape as the YouTube announcer (lib/youtube-announcements.js, from
 * feat/youtube-announcements): 'youtubeChannels' = [{ id, name, enabled, addedAt }], at most 30,
 * and 'youtubeSeen' = { [channelId]: [videoId, …] }. The announcer reads each channel's public RSS
 * feed and never announces a video published before addedAt, so a channel added here needs no
 * feed request first. Only channel ids and names are kept: nothing about the Google account.
 *
 * Integration: once both changes are in, main.js should call the announcer's reconcile() after
 * 'google-follow-channels' saves, so polling starts or stops straight away.
 */
const { cleanTitle } = require('./google-account');
const KEY = 'youtubeChannels', SEEN_KEY = 'youtubeSeen';
const MAX_FOLLOWED = 30;   // the announcer's MAX_CHANNELS
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const valid = item => item && typeof item === 'object' && CHANNEL_ID.test(item.id) && typeof item.name === 'string' && typeof item.enabled === 'boolean' && Number.isFinite(item.addedAt);

/** The ids to follow, from Settings: an array of channel ids (at most 500, the import cap). */
function validateIds(input) {
    if (!Array.isArray(input) || input.length > 500 || input.some(id => typeof id !== 'string' || !CHANNEL_ID.test(id))) throw new Error('Invalid channel list');
    return [...new Set(input)];
}

class FollowedChannels {
    constructor({ store, now = () => Date.now() }) { Object.assign(this, { store, now }); }
    all() { const list = this.store.get(KEY); return Array.isArray(list) ? list.filter(valid) : []; }
    /** What Settings shows: [{ id, name, enabled }]. */
    list() { return this.all().map(({ id, name, enabled }) => ({ id, name, enabled })); }
    /**
     * Apply a choice made from the imported subscriptions. `shown`: [{ id, title }] the person was
     * offered; `ticked`: the ids among them to follow. A shown channel that is ticked is added (one
     * already followed is left as it is, on or off); one that is unticked is removed. Channels that weren't shown (added another
     * way) are left alone.
     */
    choose(shown, ticked) {
        if (!Array.isArray(shown) || shown.length > 500) throw new Error('Invalid channel list');
        const offered = new Map();
        for (const item of shown) {
            if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !CHANNEL_ID.test(item.id)) throw new Error('Invalid channel list');
            offered.set(item.id, cleanTitle(item.title) || 'Unnamed channel');
        }
        const wanted = new Set(validateIds(ticked));
        if ([...wanted].some(id => !offered.has(id))) throw new Error('Invalid channel list');
        const current = this.all(), at = this.now();
        // A ticked channel already followed keeps its own on/off (the announcer's per-channel switch).
        const next = current.filter(channel => !offered.has(channel.id) || wanted.has(channel.id));
        for (const id of wanted) if (!next.some(channel => channel.id === id)) next.push({ id, name: offered.get(id), enabled: true, addedAt: at });
        if (next.length > MAX_FOLLOWED) throw new Error(`Nodie can follow up to ${MAX_FOLLOWED} channels. Untick some and save again.`);
        this.store.set(KEY, next);
        // A removed channel's seen videos go with it, as the announcer's own remove() does.
        const removed = current.filter(channel => !next.some(kept => kept.id === channel.id)).map(channel => channel.id);
        const seen = this.store.get(SEEN_KEY);
        if (removed.length && seen && typeof seen === 'object' && !Array.isArray(seen)) { const copy = { ...seen }; for (const id of removed) delete copy[id]; this.store.set(SEEN_KEY, copy); }
        return this.list();
    }
}

module.exports = { FollowedChannels, validateIds, KEY, MAX_FOLLOWED };
