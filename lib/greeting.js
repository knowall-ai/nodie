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
 *    are never greeted. One confident frame is enough: a still person is only re-sent by the camera
 *    about once a minute (modules/vision-frame-selector.js), so a two-frame rule would never fire.
 *  - Once per arrival: each person (by profile id, never by name) has a COOLDOWN_MS cooldown. It is
 *    set only once the greeting is accepted for speech, so a skipped greeting is still due later.
 *  - Speech goes through the announcement queue (`offer`), so its rate limit, ten-second deadline,
 *    queue cap and ANNOUNCEMENTS_ENABLED apply. Nothing is offered while the speaker is muted, while
 *    she is busy or listening, or while media is playing on Sofa (the existing "don't talk over the
 *    film" rule). Like the volume and screen rules, an unavailable Sofa report counts as nothing
 *    playing, because without Sofa there is no report at all; a media check that throws fails closed.
 *  - The text is fixed wording plus the stored profile name, nothing else.
 *  - Logs carry codes only: greeting.spoken (accepted for speech) and greeting.skipped with a
 *    `code` reason. Never the name, a face number, a vector or an image.
 */
const { repeatLimiter } = require('./repeat-limiter');
const COOLDOWN_MS = 30 * 60000, SKIP_LOG_MS = 30000;
const greeting = name => `Hello ${name}`;
const confident = face => face && face.uncertain === false && typeof face.id === 'string' && typeof face.name === 'string' && face.name.trim().length > 0;

class Greeter {
    constructor({ enabled = () => false, announcementsOn = () => true, muted = () => false, away = () => false, busy = () => null, mediaPlaying = async () => false, offer = () => false, log = () => {}, now = Date.now, cooldownMs = COOLDOWN_MS }) {
        Object.assign(this, { enabled, announcementsOn, muted, away, busy, mediaPlaying, offer, log, now, cooldownMs });
        this.greeted = new Map();
        this.skipped = repeatLimiter((code) => this.log('greeting.skipped', { code }), { interval: SKIP_LOG_MS, now });
    }

    /** `result` is FaceRecognition.analyse()'s result. Resolves once any greeting has been offered or skipped. */
    async consider(result) {
        if (!this.enabled()) return;
        if (result?.state !== 'ready' || !Array.isArray(result.faces)) return;
        const now = this.now();
        for (const [id, at] of this.greeted) if (now - at >= this.cooldownMs) this.greeted.delete(id);
        const people = new Map();
        for (const face of result.faces) if (confident(face)) people.set(face.id, face.name.trim());
        for (const [id, name] of people) {
            if (this.greeted.has(id)) continue;
            // The only await is the media read; every other gate is read again after it, with nothing
            // awaited before offer(), so she may have gone away or been busy while Sofa was asked.
            const media = await this.mediaReason();
            if (!this.enabled()) return;
            const blocked = this.blocked() ?? media;
            if (blocked) return this.skip(blocked);
            if (!this.offerGreeting(name)) { this.skip('not-queued'); continue; }
            this.greeted.set(id, now);
            this.log('greeting.spoken', {});
        }
    }

    /** Gates that are read synchronously, at the moment of offering: why not now, or null. */
    blocked() {
        if (this.away()) return 'off-screen';
        if (!this.announcementsOn()) return 'announcements-off';
        if (this.muted()) return 'muted';
        return this.busy() || null;
    }

    /** 'media-playing' while Sofa reports something playing (or the check fails), else null. */
    async mediaReason() {
        try { return await this.mediaPlaying() ? 'media-playing' : null; }
        catch { return 'media-playing'; }
    }

    offerGreeting(name) {
        // Queued greetings are checked again when they are about to be spoken (announcements.stillEligible).
        try { return this.offer(greeting(name), { eligible: () => this.stillAllowed() }) === true; }
        catch { return false; }
    }

    /** All the gates together, read at hand-over: the setting, the sync gates and the media check. */
    async stillAllowed() {
        const media = await this.mediaReason();
        return media === null && this.enabled() && this.blocked() === null;
    }

    skip(code) { this.skipped(code); return undefined; }
}

module.exports = { Greeter, greeting, COOLDOWN_MS };
