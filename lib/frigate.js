/**
 * Frigate door announcements and door questions for Nod.ie's Electron main process.
 *
 * FrigateWatcher polls Frigate's HTTP events API (no MQTT client or broker credentials needed) for
 * new events on the owner's chosen cameras, labels and zones, and offers "Someone's at the front
 * door." to the announcement queue (spoken while she is on screen, a Sofa pop-up banner while away).
 * Per-camera cooldown and quiet hours apply. While she is on screen the event's snapshot is shown in
 * her window for a few seconds; it is held in memory only (never written to disk, logged or sent to
 * the conversation model) for WHO_WINDOW_MS so "who is it?" can be answered by the existing local
 * vision model (lib/vision-analysis.js), and is then dropped. Built on the integration kit: the
 * poller is kit.createPoller (one run at a time, back-off, health), requests go through the kit's
 * safe fetch (frigate-core.cjs), and logs go through kit.createLogger (codes only).
 */
const core = require('../unmute-service/frigate-core.cjs');
const kit = require('../unmute-service/kit/index.cjs');

const WHO_LIMIT = 3, WHO_WINDOW_MS = 2 * 60000, LOOKBACK_MS = 2 * 60000, MAX_BACKOFF_MS = 60000, MAX_SEEN = 500, POLL_DEADLINE_MS = 9000;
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

/** Watcher and probe codes → Settings states and details (connections/frigate.cjs copy.details words them). */
const STATUS_OF = Object.freeze({
    'not-configured': { state: 'not-set-up' },
    'not-private': { state: 'needs-fixing', detail: 'not-private' },
    'invalid-config': { state: 'needs-fixing', detail: 'invalid' },
    'remote-host': { state: 'needs-fixing', detail: 'remote-host' },
    'insecure-remote': { state: 'needs-fixing', detail: 'insecure-remote' },
    auth: { state: 'needs-fixing', detail: 'refused' },
    // It answers, but not with a certificate Node trusts: not the same as not answering.
    tls: { state: 'unreachable', detail: 'tls' }
});
/** How long a pre-first-poll test answer is reused by Settings refreshes. */
const TEST_CACHE_MS = 15000;
const NOT_AN_ANSWER = new Set(['aborted', 'timeout']);
/** Anything else (unreachable, timeout, DNS, a bad answer) is a failing poll the watcher backs off from. */
const statusOf = code => STATUS_OF[code] || { state: 'unreachable', detail: 'backing-off' };

class FrigateWatcher {
    /**
     * load(): the validated config (core.loadConfig), re-read each start. announce(text, key, options):
     * main's createDoorAnnouncer (lib/door-dedupe.js), which claims the shared key only once the
     * announcement queue accepts it, so a dropped one never silences the doorbell. here(): she is on
     * screen and her window visible. show({image, place, ms}): send the snapshot to her window.
     * allowRemote(): the owner's switch (allowRemoteConnections). fetchImpl/lookup: unit-test seams
     * (kit.transportFor; ignored outside tests).
     */
    constructor({ load = () => core.loadConfig(), fetchImpl, lookup, announce, here = () => false, show = () => {}, vision = null, allowRemote = () => false, logger, now = () => Date.now(), timers = { setTimeout, clearTimeout } } = {}) {
        Object.assign(this, { load, fetchImpl, lookup, announce, here, show, vision, allowRemote, now, timers });
        this.log = kit.createLogger({ write: (level, event, fields) => logger?.write(level, event, fields), scope: 'frigate' });
        this.whoTimes = []; this.seen = new Set(); this.cooldown = new Map(); this.held = null; this.poller = null; this.lastCode = null;
    }
    /** Start polling when a valid private config exists. Returns a status code. */
    start() {
        // A new run tests Frigate afresh: no answer from a previous run.
        this.tested = null;
        if (this.poller) return 'running';
        try { this.config = this.load(); }
        catch (error) { if (error.code !== 'not-configured') this.log('config', { code: error.code || 'invalid-config' }); return error.code || 'invalid-config'; }
        this.client = core.createFrigate({ config: this.config, now: this.now, allowRemote: this.allowRemote, fetchImpl: this.fetchImpl, lookup: this.lookup });
        this.startedAt = this.now();
        // Every request runs the kit's home-network check and is pinned; a refusal is a failed poll
        // (logged once, backed off), never a connection.
        this.poller = kit.createPoller({
            run: ({ deadline }) => this.check({ deadline }), intervalMs: this.config.pollMs, timeoutMs: POLL_DEADLINE_MS,
            backoff: { baseMs: this.config.pollMs, maxMs: MAX_BACKOFF_MS }, now: this.now, timers: this.timers,
            onResult: () => { if (this.lastCode) { this.log('poll', { code: 'recovered' }); this.lastCode = null; } },
            onError: code => { if (code !== this.lastCode) { this.log('poll', { code }); this.lastCode = code; } }
        });
        this.poller.start();
        return 'started';
    }
    stop() { this.poller?.stop(); this.poller = null; this.held = null; }
    /** Codes only, for Settings: { state, failures, lastOkAt, lastCode, nextAt }. */
    health() { return this.poller ? this.poller.health() : { state: 'stopped' }; }
    /**
     * The Settings row (connections/frigate.cjs, status probe 'live'): the watcher's real state, as
     * fixed codes only. Running: the last poll (connected, or why it is failing and backing off);
     * before the first poll finishes, one read-only probe. Not running: why, from the setup file now.
     */
    async liveStatus(signal, { applied } = {}) {
        const place = 'here';
        // Unmute mode: a valid setup the voice service was not given (generated/mcp.json has no frigate
        // server) cannot answer door questions until the prepare step is run again. applied() → true,
        // false, or null (local voice, or no mcp.json on this computer).
        // applied may be a plain or an async function; a throw or rejection counts as unknown.
        const unapplied = async fine => (applied && await Promise.resolve().then(applied).catch(() => null) === false) ? { state: 'needs-fixing', detail: 'not-applied', place: 'server' } : { ...fine, place };
        if (!this.poller) {
            try { this.load(); } catch (error) { return { ...(STATUS_OF[error?.code] || STATUS_OF['invalid-config']), place }; }
            // A valid setup the watcher is not using (created or fixed after launch): a restart starts it.
            return unapplied({ state: 'set-up', detail: 'not-started' });
        }
        // After the first poll the row reads the poller's own health: no request of its own.
        const health = this.poller.health();
        if (health.state === 'ok') return unapplied({ state: 'connected' });
        if (health.state === 'failing') return { ...statusOf(health.lastCode), place };
        // Before it: one read-only test with Settings' signal, kept briefly so each Settings refresh does not send another.
        const now = this.now();
        let tested = this.tested && now - this.tested.at <= TEST_CACHE_MS ? this.tested : null;
        if (!tested) {
            tested = { at: now, status: (await this.client.probe({ signal })).status };
            // Only an answer from Frigate is kept: a test Settings cancelled or that ran out of time is asked again next time.
            if (!NOT_AN_ANSWER.has(tested.status) && !signal?.aborted) this.tested = tested;
        }
        return tested.status === 'ok' ? unapplied({ state: 'connected', detail: 'tested' }) : { ...statusOf(tested.status), place };
    }
    /** One poll: announce each new matching event, oldest first. */
    async check({ deadline } = {}) {
        const cfg = this.config, now = this.now();
        // Only events that started since launch and recently: no announcements for old visits after a restart.
        const after = Math.max(this.startedAt - 5000, now - LOOKBACK_MS);
        const { list } = await this.client.events(cfg, { after, limit: 25, ...(deadline ? { deadline } : {}) });
        for (const event of list.sort((a, b) => a.startMs - b.startMs)) {
            if (this.seen.has(event.id)) continue;
            // Zones fill in as the object moves: an event outside the chosen zones is checked again next poll.
            if (!core.inZone(event, cfg)) continue;
            this.remember(event.id);
            await this.handle(event, deadline);
        }
        this.hasSnapshot();
    }
    remember(id) { this.seen.add(id); if (this.seen.size > MAX_SEEN) this.seen.delete(this.seen.values().next().value); }
    async handle(event, deadline) {
        const cfg = this.config, now = this.now();
        if (!cfg.announce) return this.log('event', { code: 'announce-off' });
        if (core.inQuietHours(cfg.quietHours, now, cfg.timeZone)) return this.log('event', { code: 'quiet-hours' });
        if (now - (this.cooldown.get(event.camera) ?? -Infinity) < cfg.cooldownMs) return this.log('event', { code: 'cooldown' });
        const place = cfg.cameras[event.camera];
        const key = event.label === 'person' ? cfg.dedupeKeys[event.camera] : undefined;
        let offered;
        // Urgent (skips the five-second admission limit) only for a door-keyed person, like a doorbell press.
        try { offered = this.announce(core.announcement(event.label, place), key, { urgent: Boolean(key) }); } catch { offered = false; }
        // The cooldown starts only once an announcement was accepted.
        if (offered) this.cooldown.set(event.camera, now);
        this.log('event', { code: offered ? 'announced' : 'not-offered' });
        // The picture only while she is on screen; away, the Sofa banner is text only (no fetch at all).
        if (!offered || !event.hasSnapshot || !this.here()) return;
        let image;
        try { image = await this.client.snapshot(cfg, event.id, deadline ? { deadline } : {}); }
        catch (error) { return this.log('snapshot', { code: error?.code || 'failed' }); }
        this.held = { id: event.id, image, place, at: this.now(), description: null };
        try { this.show({ image, place, ms: cfg.snapshotMs }); this.log('snapshot', { code: 'shown' }); } catch { this.log('snapshot', { code: 'show-failed' }); }
    }
    /**
     * A door snapshot is held for "who is it?" (in memory, at most WHO_WINDOW_MS). Dropped after the
     * window, or once she is off screen or hidden: checked on every poll (a few seconds) and before
     * any "who is it?", which is refused while she is away.
     */
    hasSnapshot() { if (this.held && (this.now() - this.held.at > WHO_WINDOW_MS || !this.here())) this.held = null; return Boolean(this.held); }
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
        if (held.description) { this.log('who', { code: 'repeated' }); return { status: 'ok', place, description: held.description, say: `From ${place} camera: ${held.description}` }; }
        // At most WHO_LIMIT vision runs per WHO_WINDOW_MS, whatever the events.
        const now = this.now();
        this.whoTimes = this.whoTimes.filter(at => now - at < WHO_WINDOW_MS);
        if (this.whoTimes.length >= WHO_LIMIT) { this.log('who', { code: 'rate-limited' }); return { status: 'rate-limited', say: "I've had a few looks at the door camera just now. Ask me again in a minute." }; }
        this.whoTimes.push(now);
        let result;
        try { result = await this.vision.analyse(image); } catch { result = { status: 'unavailable' }; }
        this.log('who', { code: result?.status === 'ready' ? 'described' : String(result?.status || 'failed') });
        const description = result?.status === 'ready' ? kit.cleanText(result.description, { max: 240 }) : '';
        if (!description) return { status: 'unavailable', say: `I couldn't get a good look at the picture from ${place}.` };
        // Still the same snapshot (not replaced or dropped while the model looked): remember the answer.
        if (this.held === held) held.description = description;
        return { status: 'ok', place, description, say: `From ${place} camera: ${description}` };
    }
}

/**
 * door_activity for local voice mode, on the same kit tool host as the bridge. config: getConfig
 * (FRIGATE_CONFIG_PATH, else ~/.config/nodie/frigate.json). Returns null when Frigate is not set up.
 */
function createFrigateSkill({ config, allowRemote = () => false, fetchImpl, lookup, load } = {}) {
    const file = config?.('FRIGATE_CONFIG_PATH') || core.DEFAULT_CONFIG_PATH;
    const read = load || (() => core.loadConfig(file));
    try { read(); } catch (error) { if (error.code === 'not-configured') return null; }
    // Re-read the small private file each call so changes apply without a restart.
    const host = core.createFrigateHost(core.createFrigate({ config: read, allowRemote, fetchImpl, lookup }));
    return { tools: host.localTools, handles: host.handles, call: host.call };
}

/**
 * applied() for the Settings row (main.js): in Unmute mode, whether the voice service was given the
 * frigate server (generated/mcp.json names only); null in local voice or when that file is not here.
 * local(): local voice mode; mcpFile(): the generated mcp.json path; names: seam for tests.
 */
function voiceServiceApplied({ local, mcpFile, names = file => require('./connections').serverToolNames(file) }) {
    return async () => {
        if (local()) return null;
        const servers = await names(mcpFile());
        return servers ? servers.has('frigate') : null;
    };
}

module.exports = { FrigateWatcher, createFrigateSkill, voiceServiceApplied, asksWhoIsIt, requiresDoor, WHO_WINDOW_MS, WHO_LIMIT };
