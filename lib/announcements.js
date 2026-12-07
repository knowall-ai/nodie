const { parsePresence } = require('./presence');
/** Local command input and a small bounded announcement queue. No conversation APIs. */
function validateSay(value) {
    if (typeof value !== 'string') throw new Error('--say text must be a string');
    const text = value.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim();
    if (!text || [...text].length > 200) throw new Error('--say requires 1–200 characters after cleaning');
    return text;
}
function parseSay(argv = [], additionalData) {
    if (additionalData && Object.hasOwn(additionalData, 'say')) return { say: validateSay(additionalData.say) };
    const flags = argv.map((arg, index) => ({ arg, index })).filter(({ arg }) => arg === '--say' || (typeof arg === 'string' && arg.startsWith('--say=')));
    if (!flags.length) return null;
    if (flags.length !== 1) throw new Error('--say may only be supplied once');
    const { arg, index } = flags[0];
    const value = arg === '--say' ? argv[index + 1] : arg.slice(6);
    if (arg === '--say' && typeof value === 'string' && value.startsWith('--')) throw new Error('--say requires text');
    return { say: validateSay(value) };
}
function launch(app, argv, start, error = console.error) {
    let command, presence;
    try { command = parseSay(argv); presence = parsePresence(argv); }
    catch (err) { error(err.message); app.exit(2); return; }
    if (!app.requestSingleInstanceLock({ ...command, ...(presence ? { presence } : {}) })) { app.quit(); return; }
    if (command) { app.releaseSingleInstanceLock(); error('Nod.ie is not running. Start Nod.ie normally before using --say.'); app.exit(1); return; }
    // --presence alone only reports whether Nod.ie is on screen: it must never start her (and her microphone).
    // With --background (Sofa's start at boot) she does start, windowless, with that presence (main.js).
    if (presence && !argv.includes('--background')) { app.releaseSingleInstanceLock(); app.exit(0); return; }
    start();
}
/**
 * Announcements wait until Nod.ie is on screen (presence 'here', see lib/presence.js).
 *  - Here: each must start within ten seconds of arriving (deadline), as before.
 *  - Away: held, not played, for up to `holdMs` (default 15 minutes) from arrival; then dropped
 *    ('expired-away'). On return, held ones play oldest first, at least five seconds apart (the
 *    renderer spaces starts), each given ten more seconds than the one before. After a real
 *    absence (ABSENT_MS or longer, not a flap) with more than one held, the first says "While you were away:".
 *  - A small queue (MAX_QUEUE), oldest first; identical text already waiting is not queued again.
 *    Items put back (requeue) go to the front and the cap still holds: the newest is dropped.
 *  - Urgent ones (doorbell, someone at the door) go ahead of the rest, oldest urgent first, and are
 *    never refused because the queue is full: the oldest non-urgent one waiting makes room
 *    ('evicted'). At most MAX_URGENT urgent ones wait; another is refused ('queue-full'), so
 *    urgent never pushes out urgent. Off screen they are offered as pop-ups first too.
 *  - One handed to the page and not yet played when she goes away comes back (giveBack 'away')
 *    and is held again. One cut off mid-sentence comes back once ('interrupted'); a second cut drops it.
 *  - One admitted per five seconds (rate limit). Main never hands one over while away.
 *  - Optional `banner(text)`: one offered while away is first sent as a silent pop-up (Sofa's
 *    notify). Shown: delivered, never spoken later. Anything else (locked, rate limited, older
 *    Sofa, no Sofa, the setting says wait: banner returns null): held as above. While the banner
 *    is being sent the item is not handed over, so it cannot be both shown and spoken. Going away
 *    offers what is already waiting too, once the absence is real (ABSENT_MS). Pop-ups go one at a time, oldest first, within Sofa's
 *    limits (BANNER_LIMITS, sliding windows); each is tried once.
 * Presence is read lazily through `away()`, so it works whatever decides presence (launcher or
 * window); presenceChanged() (main's presenceGate.onChange) times absences exactly.
 */
/** ANNOUNCEMENTS_HOLD_MINUTES: how long to hold while away (0–1440, default 15). */
function holdMinutes(value) {
    // Blank or whitespace is not 0: Number('  ') would be 0 and drop everything at once.
    const text = typeof value === 'string' ? value.trim() : value;
    const minutes = Number(text);
    return text === undefined || text === null || text === '' || !Number.isFinite(minutes) ? 15 : Math.min(1440, Math.max(0, minutes));
}
// Sofa's notify limits, sliding windows exactly as Sofa counts them: at most 2 in any 10 s and
// 4 in any 60 s. A small margin allows for the two clocks and the socket round trip.
const BANNER_LIMITS = [{ count: 2, windowMs: 10000 }, { count: 4, windowMs: 60000 }], BANNER_MARGIN_MS = 250;
const MAX_QUEUE = 5, MAX_URGENT = 3, HERE_MS = 10000, ABSENT_MS = 3000, HOLD_MS = 15 * 60000, LEAD_IN = 'While you were away:';
class Announcements {
    constructor({ enabled, synthesize, log = () => {}, now = Date.now, away = () => false, holdMs = HOLD_MS, banner = null, onBanner = () => {}, timers = { setTimeout, clearTimeout } }) {
        Object.assign(this, { enabled, synthesize, log, now, away, holdMs, banner, onBanner, timers });
        this.bannerTimes = []; this.drainTimer = null; this.draining = false;
        this.last = -Infinity;
        this.queue = [];
        this.awaySince = null;
        this.absence = 0;
        this.handed = null;
        this.seq = 0;
    }
    /** Presence changed (main's presenceGate.onChange): times the absence and re-arms held ones now. */
    presenceChanged() {
        this.refresh();
        // Gone off screen: what is already waiting is offered as pop-ups too, oldest first.
        if (this.away()) void this.drainBanners();
        else this.clearDrainTimer();
    }
    clearDrainTimer() { if (this.drainTimer) { this.timers.clearTimeout(this.drainTimer); this.drainTimer = null; } }
    /** Shutting down: no more pop-ups, no timer left behind. */
    dispose() { this.disposed = true; this.clearDrainTimer(); }
    /** Run drainBanners() again in `ms` (one timer at a time; it does not keep the process alive). */
    retryDrain(ms) {
        if (this.drainTimer || this.disposed) return;
        const timer = this.drainTimer = this.timers.setTimeout(() => { this.drainTimer = null; void this.drainBanners(); }, Math.max(1, Math.ceil(ms)));
        timer?.unref?.();
    }
    /** Track how long she has been away; seen lazily too, so a missed onChange is only less exact. */
    track(away, now) {
        if (away) { if (this.awaySince === null) this.awaySince = now; }
        else if (this.awaySince !== null) { this.absence = now - this.awaySince; this.awaySince = null; }
    }
    /** Hold while away; re-arm held ones on return; drop what has run out of time. */
    refresh() {
        const now = this.now(), away = this.away();
        this.track(away, now);
        if (!this.enabled()) { if (this.queue.length) { this.queue.forEach(() => this.log('disabled')); this.queue = []; } return; }
        if (away) {
            for (const item of this.queue) item.held = true;
        } else {
            const held = this.queue.filter(item => item.held && now < item.received + this.holdMs);
            // A flap (away for a moment) is not an absence: no "While you were away:".
            const absent = this.absence >= ABSENT_MS;
            held.forEach((item, index) => { item.held = false; item.deadline = now + HERE_MS * (index + 1); item.leadIn = absent && held.length > 1 && index === 0; });
            // Used once, at the return it measured: a later put-back while here is not "while you were away".
            this.absence = 0;
            this.clearDrainTimer();
        }
        this.queue = this.queue.filter(item => {
            if (item.held ? now < item.received + this.holdMs : now < item.deadline) return true;
            this.log(item.held ? 'expired-away' : 'expired'); return false;
        });
    }
    /** Put one back at the front (held if away). The cap includes it: the newest waiting one goes. */
    requeue(item) {
        const now = this.now();
        if (now >= item.received + this.holdMs) { this.log('expired-away'); return false; }
        item.held = true; item.leadIn = false; item.deadline = now + HERE_MS;
        // Back at the front, but an ordinary one never goes ahead of a waiting doorbell.
        this.queue.splice(item.urgent ? 0 : this.urgentCount(), 0, item);
        while (this.queue.length > MAX_QUEUE) { this.dropNewest(); this.log('queue-full'); }
        this.refresh();
        return true;
    }
    /** How many urgent ones wait; they are always the first ones in the queue. */
    urgentCount() { return this.queue.filter(item => item.urgent).length; }
    /** Over the cap: the newest non-urgent one goes (an urgent one only if nothing else waits). */
    dropNewest() {
        const index = this.queue.findLastIndex(item => !item.urgent);
        this.queue.splice(index === -1 ? this.queue.length - 1 : index, 1);
    }
    /**
     * `urgent` (doorbell): skips the five-second admission limit, goes ahead of the ordinary ones
     * (after other urgent ones; the one playing is not in the queue) and, when the queue is full,
     * evicts the oldest ordinary one waiting instead of being refused. Duplicates and spacing still
     * apply, and at most MAX_URGENT urgent ones wait, so urgent never evicts urgent.
     */
    offer(value, { urgent = false } = {}) {
        const text = validateSay(value);
        if (!this.enabled()) { this.log('disabled'); return false; }
        if (!urgent && this.now() - this.last < 5000) { this.log('rate-limited'); return false; }
        this.last = this.now();
        this.refresh();
        const same = text.toLowerCase();
        if (this.queue.some(item => item.text.toLowerCase() === same) || this.working?.toLowerCase() === same) { this.log('duplicate'); return false; }
        if (urgent && this.urgentCount() >= MAX_URGENT) { this.log('queue-full'); return false; }
        if (this.queue.length >= MAX_QUEUE) {
            // One being sent as a pop-up right now is left alone (it may already be on Sofa's screen).
            const victims = urgent ? this.queue.filter(item => !item.urgent && !item.sending) : [];
            if (!victims.length) { this.log('queue-full'); return false; }
            const oldest = victims.reduce((a, b) => (b.received < a.received ? b : a));
            this.queue.splice(this.queue.indexOf(oldest), 1);
            this.log('evicted');
        }
        const away = this.away();
        const item = { text, received: this.now(), deadline: this.now() + HERE_MS, held: away, ...(urgent ? { urgent: true } : {}) };
        this.queue.splice(urgent ? this.urgentCount() : this.queue.length, 0, item);
        if (away) void this.drainBanners();
        return true;
    }
    /** Milliseconds until offer() would admit another (its one-per-five-seconds limit); 0 when it would now. */
    admitIn() { return Math.max(0, this.last + 5000 - this.now()); }
    /** Sofa's budget, kept here so a burst is held rather than refused: true when a pop-up may go now. */
    /** The earliest time another pop-up may go within Sofa's limits (now, or later). */
    nextBannerAt(now = this.now()) {
        const longest = Math.max(...BANNER_LIMITS.map(limit => limit.windowMs)) + BANNER_MARGIN_MS;
        this.bannerTimes = this.bannerTimes.filter(at => now - at < longest);
        let next = now;
        for (const { count, windowMs } of BANNER_LIMITS) {
            const recent = this.bannerTimes.filter(at => now - at < windowMs + BANNER_MARGIN_MS);
            // The oldest of the last `count` sends must leave the window first.
            if (recent.length >= count) next = Math.max(next, recent[recent.length - count] + windowMs + BANNER_MARGIN_MS);
        }
        return next;
    }
    /**
     * While away, offer each waiting announcement as a pop-up once, oldest first, one at a time,
     * within Sofa's limits; when they are reached, try again at the earliest allowed time. Urgent ones
     * are at the front of the queue, so a doorbell is the next pop-up. Anything not
     * shown stays held and is spoken on return. Ones that were already waiting when she left are
     * offered only once she has been away ABSENT_MS, so a flap never puts up a pop-up while she is
     * on screen; ones that arrive while she is away go at once.
     */
    async drainBanners() {
        if (!this.banner || this.draining || this.disposed) return;
        this.draining = true;
        try {
            while (!this.disposed && this.enabled() && this.away()) {
                const now = this.now();
                this.track(true, now);
                const settled = now - this.awaySince >= ABSENT_MS;
                const untried = this.queue.filter(entry => !entry.bannerTried);
                const item = untried.find(entry => settled || entry.received >= this.awaySince);
                if (!item) {
                    // Only ones from before she left: try again once the absence is real.
                    if (untried.length) this.retryDrain(this.awaySince + ABSENT_MS - now);
                    break;
                }
                const next = this.nextBannerAt(now);
                if (next > now) { this.retryDrain(next - now); break; }
                this.bannerTimes.push(now);
                item.bannerTried = true;
                // null: the setting says wait. Nothing was sent, so it does not count, and stop.
                if (await this.showBanner(item) === null) { item.bannerTried = false; this.bannerTimes.splice(this.bannerTimes.lastIndexOf(now), 1); break; }
            }
        } finally { this.draining = false; }
    }
    /**
     * A reply she gave to someone who pressed to talk or woke her, shown as a pop-up while she is away
     * (lib/voice-service.js): now or not at all, never queued or spoken later, within the same Sofa budget as the
     * announcement pop-ups. Resolves 'shown' or why not: 'here', 'off' (the setting says wait), 'rate_limited'
     * (Sofa's budget is used up), 'unavailable', or Sofa's error code.
     */
    async popup(text) {
        if (!this.banner || this.disposed) return 'unavailable';
        if (!this.away()) return 'here';
        const now = this.now();
        if (this.nextBannerAt(now) > now) return 'rate_limited';
        let send;
        try { send = this.banner(text); } catch { send = null; }
        if (!send) return 'off';
        this.bannerTimes.push(now);
        try { await send; return 'shown'; } catch (error) { return typeof error?.code === 'string' ? error.code : 'failed'; }
    }
    /** Try the pop-up; on success the item is delivered and leaves the queue. Codes only are reported. */
    async showBanner(item) {
        let send;
        try { send = this.banner(item.text); } catch { send = null; }
        if (!send) return null;
        item.sending = true;
        try {
            await send;
            const index = this.queue.indexOf(item);
            if (index !== -1) this.queue.splice(index, 1);
            this.onBanner('shown');
            return true;
        } catch (error) {
            this.onBanner(typeof error?.code === 'string' ? error.code : 'failed');
            return false;
        } finally { item.sending = false; }
    }
    /** How many are waiting (for Settings); never their text. */
    waiting() { this.refresh(); return this.queue.length; }
    hasPending() {
        this.refresh();
        // The front one is still being offered as a pop-up: wait for Sofa's answer (at most a few seconds).
        return !this.away() && !this.working && this.queue.length > 0 && !this.queue[0].sending;
    }
    async take(busy) {
        if (!this.hasPending()) return null;
        if (busy !== false) return null;
        const item = this.queue.shift(); this.working = item.text;
        try {
            const audio = await this.synthesize(item.leadIn ? `${LEAD_IN} ${item.text}` : item.text, item.deadline - this.now());
            if (!this.enabled() || this.away() || this.now() >= item.deadline) {
                // Gone away while it was being synthesized: hold it again (back at the front) instead of losing it.
                if (this.enabled() && this.away()) { this.requeue(item); return null; }
                this.log(!this.enabled() ? 'disabled' : 'expired'); return null;
            }
            item.id = ++this.seq; this.handed = item;
            return { id: item.id, audio, deadline: item.deadline };
        } catch { this.log('unavailable'); return { unavailable: true }; }
        finally { this.working = null; }
    }
    /** The page played (or dropped) the one it was handed: a later give-back with that id is refused. */
    played(id) { if (this.handed && this.handed.id === id) this.handed = null; }
    /**
     * The page gives back the one it was handed (`id`) because she went off screen:
     * 'away' = not played yet, held again; 'interrupted' = cut off mid-sentence, held again once.
     */
    giveBack(id, reason) {
        const item = this.handed;
        if (!item || item.id !== id || !['away', 'interrupted'].includes(reason)) return false;
        this.handed = null;
        if (!this.enabled()) { this.log('disabled'); return false; }
        if (reason === 'interrupted') {
            if (item.interrupted) { this.log('interrupted-again'); return false; }
            item.interrupted = true; this.log('interrupted');
        }
        return this.requeue(item);
    }
}
module.exports = { validateSay, parseSay, launch, Announcements, MAX_QUEUE, MAX_URGENT, LEAD_IN, ABSENT_MS, BANNER_LIMITS, BANNER_MARGIN_MS, holdMinutes };
