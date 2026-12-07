/**
 * Frigate door announcements and door questions for Nod.ie's Electron main process.
 *
 * FrigateWatcher polls Frigate's HTTP events API (no MQTT client or broker credentials needed) for
 * new events on the owner's chosen cameras, labels and zones, and offers "Someone's at the front
 * door." to the announcement queue (spoken while she is on screen, a Sofa pop-up banner while away).
 * Per-camera cooldown and quiet hours apply. While she is on screen the event's snapshot is shown in
 * her window for a few seconds; it is held in memory only (never written to disk, logged or sent to
 * the conversation model) for WHO_WINDOW_MS so "who is it?" can be answered by the existing local
 * vision model (lib/vision-analysis.js), and is then dropped. Logs carry codes only.
 */
const core = require('../unmute-service/frigate-core.cjs');

const WHO_LIMIT = 3, WHO_WINDOW_MS = 2 * 60000, LOOKBACK_MS = 2 * 60000, MAX_BACKOFF_MS = 60000, MAX_SEEN = 500;
// "Who is it?", "who's at the door?", "who was that?", "what do they look like?"
const WHO_IS_IT = /\b(?:who(?:'s| is| was|s)\s+(?:it|that|there|at\s+the\s+(?:\w+\s+)?(?:door|gate)|outside)|what\s+do(?:es)?\s+(?:they|he|she|it)\s+look\s+like|who\s+(?:came|rang|is\s+here))\b/i;
const asksWhoIsIt = text => typeof text === 'string' && text.length <= 300 && WHO_IS_IT.test(text);
// Door-history topic for local voice: offer door_activity only on these turns (or a short follow-up).
const DOOR_TOPIC = /\b(?:door(?:bell|step)?|porch|gate|driveway|visitors?|delivery|deliveries|courier|postman|post ?man|parcel|anyone (?:come|came|call|called|been|here|round|at)|anybody (?:come|came|call|called|been|here|round|at)|someone (?:come|came|call|called|been|at)|who came|who'?s been|cameras?|frigate)\b/i;
function requiresDoor(text, history = []) {
    if (DOOR_TOPIC.test(text)) return true;
    if (text.length >= 80) return false;
    const last = history.filter(m => m.role === 'user' && typeof m.content === 'string').at(-1);
    return Boolean(last && last.content.length < 200 && DOOR_TOPIC.test(last.content));
}

class FrigateWatcher {
    /**
     * load(): the validated config (core.loadConfig), re-read each start; announce(text, key, options): the
     * announcement queue (main's doorAnnounce, shared with the doorbell's dedupe); here(): she is on
     * screen; show({image, place, ms}): send the snapshot to her window; allowRemote(): NODIE_ALLOW_REMOTE_AI;
     * lookup: DNS resolver for the home-network check (tests). Every request is checked and pinned (frigate-core).
     * announce is main's createDoorAnnouncer (lib/door-dedupe.js): the shared key is claimed only once the
     * announcement is accepted, so a dropped one never silences the doorbell.
     */
    constructor({ load = () => core.loadConfig(), fetchImpl = fetch, announce, here = () => false, show = () => {}, vision = null, allowRemote = () => false, lookup, logger, now = () => Date.now(), timers = { setTimeout, clearTimeout } } = {}) {
        Object.assign(this, { load, fetchImpl, announce, here, show, vision, allowRemote, lookup, logger, now, timers });
        this.whoTimes = [];
        this.seen = new Set(); this.cooldown = new Map(); this.held = null; this.running = false; this.lastCode = null;
    }
    log(event, code) { this.logger?.write('info', event, { code }); }
    /** Start polling when a valid private config exists and Frigate is on the home network. Returns a status code. */
    async start() {
        if (this.running) return 'running';
        try { this.config = this.load(); }
        catch (error) { if (error.code !== 'not-configured') this.log('frigate.config', error.code || 'invalid-config'); return error.code || 'invalid-config'; }
        // Refuse early (and say why once); every request repeats the check and pins the checked addresses.
        const { refusal } = await core.checkedEndpoint(this.config.url, { allowRemote: this.allowRemote() === true, ...(this.lookup ? { lookup: this.lookup } : {}) });
        if (refusal) { this.log('frigate.config', refusal); return refusal; }
        this.client = core.createFrigate({ config: this.config, fetchImpl: this.fetchImpl, now: this.now, allowRemote: this.allowRemote, ...(this.lookup ? { lookup: this.lookup } : {}) });
        this.startedAt = this.now(); this.running = true; this.delay = this.config.pollMs;
        this.schedule(0);
        return 'started';
    }
    stop() { this.running = false; this.timers.clearTimeout(this.timer); this.timer = null; this.held = null; }
    schedule(ms) { if (this.running) this.timer = this.timers.setTimeout(() => { void this.poll(); }, ms); }
    async poll() {
        try {
            await this.check();
            this.delay = this.config.pollMs;
            if (this.lastCode) { this.log('frigate.poll', 'recovered'); this.lastCode = null; }
        } catch (error) {
            const code = error?.code || 'failed';
            // Back off up to a minute; log a failure once per change, not every poll.
            this.delay = Math.min(MAX_BACKOFF_MS, this.delay * 2);
            if (code !== this.lastCode) { this.log('frigate.poll', code); this.lastCode = code; }
        }
        this.schedule(this.delay);
    }
    /** One poll: announce each new matching event, oldest first. Exposed for tests. */
    async check() {
        const cfg = this.config, now = this.now();
        // Only events that started since launch and recently: no announcements for old visits after a restart.
        const after = Math.max(this.startedAt - 5000, now - LOOKBACK_MS);
        const { list } = await this.client.events(cfg, { after, limit: 25 });
        for (const event of list.sort((a, b) => a.startMs - b.startMs)) {
            if (this.seen.has(event.id)) continue;
            // Zones fill in as the object moves: an event outside the chosen zones is checked again next poll.
            if (!core.inZone(event, cfg)) continue;
            this.remember(event.id);
            await this.handle(event);
        }
        this.hasSnapshot();
    }
    remember(id) { this.seen.add(id); if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value); }
    async handle(event) {
        const cfg = this.config, now = this.now();
        if (!cfg.announce) return this.log('frigate.event', 'announce-off');
        if (core.inQuietHours(cfg.quietHours, now, cfg.timeZone)) return this.log('frigate.event', 'quiet-hours');
        if (now - (this.cooldown.get(event.camera) ?? -Infinity) < cfg.cooldownMs) return this.log('frigate.event', 'cooldown');
        const place = cfg.cameras[event.camera];
        const key = event.label === 'person' ? cfg.dedupeKeys[event.camera] : undefined;
        let offered;
        // Urgent (skips the five-second admission limit) only for a door-keyed person, like a doorbell press.
        try { offered = this.announce(core.announcement(event.label, place), key, { urgent: Boolean(key) }); } catch { offered = false; }
        // The cooldown starts only once an announcement was accepted.
        if (offered) this.cooldown.set(event.camera, now);
        this.log('frigate.event', offered ? 'announced' : 'not-offered');
        // The picture only while she is on screen; away, the Sofa banner is text only (no fetch at all).
        if (!offered || !event.hasSnapshot || !this.here()) return;
        let image;
        try { image = await this.client.snapshot(cfg, event.id); }
        catch (error) { return this.log('frigate.snapshot', error?.code || 'failed'); }
        this.held = { id: event.id, image, place, at: this.now(), description: null };
        try { this.show({ image, place, ms: cfg.snapshotMs }); this.log('frigate.snapshot', 'shown'); } catch { this.log('frigate.snapshot', 'show-failed'); }
    }
    /** A door snapshot is held for "who is it?" (in memory, at most WHO_WINDOW_MS). */
    // Dropped after the window, or once she is off screen or hidden: checked on every poll (a few
    // seconds) and before any "who is it?", which is refused while she is away.
    hasSnapshot() { if (this.held && (this.now() - this.held.at > WHO_WINDOW_MS || !this.here())) this.held = null; return Boolean(this.held); }
    /** Presence changed (main's presenceGate.onChange): away drops the held snapshot at once. */
    presenceChanged() { this.hasSnapshot(); }
    /**
     * "Who is it?" right after an announcement: describe the held snapshot with the local vision
     * model. Returns null when the words do not ask or no snapshot is held (the turn goes on as
     * usual); otherwise {say} for her to speak, or {status, say} when it could not be seen.
     */
    async describeVisitor(text) {
        if (!asksWhoIsIt(text) || !this.hasSnapshot() || !this.vision) return null;
        const held = this.held, { image, place } = held;
        // One vision description per event: a repeat "who is it?" gets the same answer.
        if (held.description) { this.log('frigate.who', 'repeated'); return { status: 'ok', place, description: held.description, say: `From ${place} camera: ${held.description}` }; }
        // At most WHO_LIMIT vision runs per WHO_WINDOW_MS, whatever the events.
        const now = this.now();
        this.whoTimes = this.whoTimes.filter(at => now - at < WHO_WINDOW_MS);
        if (this.whoTimes.length >= WHO_LIMIT) { this.log('frigate.who', 'rate-limited'); return { status: 'rate-limited', say: "I've had a few looks at the door camera just now. Ask me again in a minute." }; }
        this.whoTimes.push(now);
        let result;
        try { result = await this.vision.analyse(image); } catch { result = { status: 'unavailable' }; }
        this.log('frigate.who', result?.status === 'ready' ? 'described' : String(result?.status || 'failed').slice(0, 20));
        if (result?.status !== 'ready' || typeof result.description !== 'string') return { status: 'unavailable', say: `I couldn't get a good look at the picture from ${place}.` };
        const description = result.description.replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
        // Still the same snapshot (not replaced or dropped while the model looked): remember the answer.
        if (this.held === held) held.description = description;
        return { status: 'ok', place, description, say: `From ${place} camera: ${description}` };
    }
}

/** door_activity for local voice mode (Ollama function format). Returns null when Frigate is not set up. */
function createFrigateSkill({ load = () => core.loadConfig(), fetchImpl, allowRemote = () => false, lookup } = {}) {
    try { load(); } catch { return null; }
    // Re-read the small private file each call so changes apply without a restart.
    // Same home-network check, pinned, as the watcher: every call re-checks the address.
    const client = core.createFrigate({ config: () => load(), allowRemote, ...(fetchImpl ? { fetchImpl } : {}), ...(lookup ? { lookup } : {}) });
    return {
        tools: client.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
        handles: client.handles,
        call: client.call
    };
}

module.exports = { FrigateWatcher, createFrigateSkill, asksWhoIsIt, requiresDoor, WHO_WINDOW_MS, WHO_LIMIT, connection: core.connection };
