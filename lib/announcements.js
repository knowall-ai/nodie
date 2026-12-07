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
 *    renderer spaces starts), each given ten more seconds than the one before; when more than one was held the first says "While you were away:".
 *  - A small queue (MAX_QUEUE), oldest first; identical text already waiting is not queued again.
 *  - One admitted per five seconds (rate limit). Main never hands one over while away.
 * Presence is read lazily through `away()`, so it works whatever decides presence (launcher or window).
 */
/** ANNOUNCEMENTS_HOLD_MINUTES: how long to hold while away (0–1440, default 15). */
function holdMinutes(value) {
    const minutes = Number(value);
    return value === undefined || value === null || value === '' || !Number.isFinite(minutes) ? 15 : Math.min(1440, Math.max(0, minutes));
}
const MAX_QUEUE = 5, HERE_MS = 10000, HOLD_MS = 15 * 60000, LEAD_IN = 'While you were away:';
class Announcements {
    constructor({ enabled, synthesize, log = () => {}, now = Date.now, away = () => false, holdMs = HOLD_MS }) {
        Object.assign(this, { enabled, synthesize, log, now, away, holdMs });
        this.last = -Infinity;
        this.queue = [];
    }
    /** Hold while away; re-arm held ones on return; drop what has run out of time. */
    refresh() {
        const now = this.now();
        if (!this.enabled()) { if (this.queue.length) { this.queue.forEach(() => this.log('disabled')); this.queue = []; } return; }
        if (this.away()) {
            for (const item of this.queue) item.held = true;
        } else {
            const held = this.queue.filter(item => item.held && now < item.received + this.holdMs);
            held.forEach((item, index) => { item.held = false; item.deadline = now + HERE_MS * (index + 1); item.leadIn = held.length > 1 && index === 0; });
        }
        this.queue = this.queue.filter(item => {
            if (item.held ? now < item.received + this.holdMs : now < item.deadline) return true;
            this.log(item.held ? 'expired-away' : 'expired'); return false;
        });
    }
    offer(value) {
        const text = validateSay(value);
        if (!this.enabled()) { this.log('disabled'); return false; }
        if (this.now() - this.last < 5000) { this.log('rate-limited'); return false; }
        this.last = this.now();
        this.refresh();
        const same = text.toLowerCase();
        if (this.queue.some(item => item.text.toLowerCase() === same) || this.working?.toLowerCase() === same) { this.log('duplicate'); return false; }
        if (this.queue.length >= MAX_QUEUE) { this.log('queue-full'); return false; }
        const away = this.away();
        this.queue.push({ text, received: this.now(), deadline: this.now() + HERE_MS, held: away });
        return true;
    }
    /** Milliseconds until offer() would admit another (its one-per-five-seconds limit); 0 when it would now. */
    admitIn() { return Math.max(0, this.last + 5000 - this.now()); }
    /** How many are waiting (for Settings); never their text. */
    waiting() { this.refresh(); return this.queue.length; }
    hasPending() {
        this.refresh();
        return !this.away() && !this.working && this.queue.length > 0;
    }
    async take(busy) {
        if (!this.hasPending()) return null;
        if (busy !== false) return null;
        const item = this.queue.shift(); this.working = item.text;
        try {
            const audio = await this.synthesize(item.leadIn ? `${LEAD_IN} ${item.text}` : item.text, item.deadline - this.now());
            if (!this.enabled() || this.away() || this.now() >= item.deadline) {
                // Gone away while it was being synthesized: hold it again (back at the front) instead of losing it.
                if (this.enabled() && this.away() && this.now() < item.received + this.holdMs) { item.held = true; this.queue.unshift(item); return null; }
                this.log(!this.enabled() ? 'disabled' : this.away() ? 'expired-away' : 'expired'); return null;
            }
            return { audio, deadline: item.deadline };
        } catch { this.log('unavailable'); return { unavailable: true }; }
        finally { this.working = null; }
    }
}
module.exports = { validateSay, parseSay, launch, Announcements, MAX_QUEUE, LEAD_IN, holdMinutes };
