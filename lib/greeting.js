/**
 * "Hello Ben": greets an enrolled person she recognises on camera.
 *
 * Fed only the result of the on-screen face analysis (main.js face-analyse). That handler already
 * runs only while she is on screen (presenceGate.guard), so this module never opens the camera and
 * never runs recognition itself.
 *
 * Rules, in order:
 *  - Only a confident match counts: a named profile that the face store itself reported as not
 *    uncertain (lib/face-recognition.js, its own threshold and margin). Unknown or uncertain faces
 *    are never greeted.
 *  - The same person must be seen in CONFIRM_FRAMES separate frames within CONFIRM_MS, so one stray
 *    frame never greets anyone.
 *  - Once per arrival: each person (by profile id, never by name) has a COOLDOWN_MS cooldown. It is
 *    set only once the greeting is accepted for speech, so a skipped greeting is still due later.
 *  - Speech goes through the announcement queue (`offer`), so its rate limit, ten-second deadline,
 *    queue cap and ANNOUNCEMENTS_ENABLED apply. Nothing is offered while the speaker is muted, while
 *    she is busy or listening, or while media is playing on Sofa (the existing "don't talk over the
 *    film" rule).
 *  - The text is fixed wording plus the stored profile name, nothing else.
 *  - Logs carry codes only: greeting.spoken (accepted for speech) and greeting.skipped with a
 *    `code` reason. Never the name, a face number, a vector or an image.
 */
const { repeatLimiter } = require('./repeat-limiter');
const COOLDOWN_MS = 30 * 60000, CONFIRM_FRAMES = 2, CONFIRM_MS = 10000, SKIP_LOG_MS = 30000;
const greeting = name => `Hello ${name}`;
const confident = face => face && face.uncertain === false && typeof face.id === 'string' && typeof face.name === 'string' && face.name.trim().length > 0;

class Greeter {
    constructor({ enabled = () => false, announcementsOn = () => true, muted = () => false, away = () => false, busy = () => null, mediaPlaying = async () => false, offer = () => false, log = () => {}, now = Date.now, cooldownMs = COOLDOWN_MS }) {
        Object.assign(this, { enabled, announcementsOn, muted, away, busy, mediaPlaying, offer, log, now, cooldownMs });
        this.greeted = new Map();
        this.seen = new Map();
        this.skipped = repeatLimiter((code) => this.log('greeting.skipped', { code }), { interval: SKIP_LOG_MS, now });
    }

    /** `result` is FaceRecognition.analyse()'s result. Resolves once any greeting has been offered or skipped. */
    async consider(result) {
        if (!this.enabled()) { this.seen.clear(); return; }
        if (result?.state !== 'ready' || !Array.isArray(result.faces)) return;
        const now = this.now();
        for (const [id, at] of this.greeted) if (now - at >= this.cooldownMs) this.greeted.delete(id);
        for (const [id, seen] of this.seen) if (now - seen.last >= CONFIRM_MS) this.seen.delete(id);
        if (this.away()) return this.skip('off-screen');
        const names = new Map();
        for (const face of result.faces) if (confident(face)) names.set(face.id, face.name.trim());
        const due = [];
        for (const [id, name] of names) {
            const seen = this.seen.get(id) ?? { count: 0, last: now };
            seen.count += 1; seen.last = now; this.seen.set(id, seen);
            if (seen.count >= CONFIRM_FRAMES && !this.greeted.has(id)) due.push({ id, name });
        }
        for (const person of due) {
            const blocked = await this.blocked();
            if (blocked) { this.skip(blocked); continue; }
            if (!this.offerGreeting(person.name)) { this.skip('not-queued'); continue; }
            this.greeted.set(person.id, now);
            this.log('greeting.spoken', {});
        }
    }

    /** Why a greeting may not be offered right now, or null when it may. */
    async blocked() {
        if (!this.announcementsOn()) return 'announcements-off';
        if (this.muted()) return 'muted';
        const busy = this.busy();
        if (busy) return busy;
        try { if (await this.mediaPlaying()) return 'media-playing'; }
        catch { return 'media-playing'; }
        return null;
    }

    offerGreeting(name) {
        try { return this.offer(greeting(name)) === true; }
        catch { return false; }
    }

    skip(code) { this.skipped(code); return undefined; }
}

module.exports = { Greeter, greeting, COOLDOWN_MS, CONFIRM_FRAMES, CONFIRM_MS };
