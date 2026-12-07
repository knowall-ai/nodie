/**
 * One announcement per real-world event, whichever source saw it first.
 *
 * A doorbell press and a camera person event (the Frigate integration) describe the same visitor.
 * Both sources call `claim(key)` with a shared key, `front-door` by default: the first caller in a
 * window wins and speaks, the others get false and stay silent. Keys are short fixed tokens chosen
 * by the owner or the integration, never text from Home Assistant, a camera or a person.
 */
const KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DEFAULT_KEY = 'front-door';
const DEFAULT_WINDOW_MS = 30000;

class DoorDedupe {
    constructor({ windowMs = DEFAULT_WINDOW_MS, now = Date.now, max = 50 } = {}) {
        Object.assign(this, { windowMs, now, max });
        this.seen = new Map();
    }
    /** Would a claim succeed now? Does not record anything (claim only once the announcement was accepted). */
    free(key = DEFAULT_KEY) {
        if (typeof key !== 'string' || !KEY.test(key)) return true;
        const at = this.seen.get(key);
        return at === undefined || this.now() - at >= this.windowMs;
    }
    /** True when the caller should announce; false when another source already did inside the window. */
    claim(key = DEFAULT_KEY) {
        if (typeof key !== 'string' || !KEY.test(key)) return true; // an odd key never blocks an announcement
        const now = this.now();
        for (const [k, at] of this.seen) if (now - at >= this.windowMs) this.seen.delete(k);
        const at = this.seen.get(key);
        if (at !== undefined && now - at < this.windowMs) return false;
        if (this.seen.size >= this.max) this.seen.delete(this.seen.keys().next().value);
        this.seen.set(key, now);
        return true;
    }
}
/** announce(text, key, options): offer() it, claiming the shared key only once it was accepted. */
function createDoorAnnouncer(announcements, dedupe = new DoorDedupe()) {
    const announce = (text, key, options) => {
        if (key && !dedupe.free(key)) return false;
        const accepted = announcements.offer(text, options);
        if (accepted && key) dedupe.claim(key);
        return accepted;
    };
    announce.dedupe = dedupe;
    return announce;
}
module.exports = { createDoorAnnouncer, DoorDedupe, DEFAULT_KEY, DEFAULT_WINDOW_MS, KEY };
