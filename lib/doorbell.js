/**
 * Doorbell and parcel announcements from Home Assistant (Electron main process).
 *
 * Extends the existing Home Assistant connection: the same url and token in
 * ~/.config/nodie/home-assistant.json (mode 600), plus an optional "doorbell" block naming the
 * owner's chosen entities. Read only: after authenticating, the only messages ever sent are
 * subscribe_trigger (state triggers for the chosen entity ids) and ping. No service calls.
 *
 * Privacy and safety:
 *  - local network only (the private-host check also used for the speech and memory services),
 *    unless NODIE_ALLOW_REMOTE_AI is set; no redirects; message size and handshake time capped.
 *  - entity names, states and attributes are untrusted data and are validated; none of them is
 *    ever spoken. The text is fixed wording plus the owner's own label from the config file.
 *  - logs carry short codes only, never entity ids, labels, states or the url.
 */
const fs = require('node:fs');
const net = require('node:net');
const dns = require('node:dns/promises');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');
const core = require('../unmute-service/home-assistant.cjs');
const { endpointRefusal } = require('./ai-endpoints');
const STABLE_MS = 60000;
const { DEFAULT_KEY, KEY } = require('./door-dedupe');

const DEFAULT_CONFIG = path.join(os.homedir(), '.config/nodie/home-assistant.json');
const ENTITY = /^(binary_sensor|event|sensor)\.[a-z0-9_]{1,100}$/;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 '-]{0,29}$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MAX_ENTITIES = 10, MAX_PAYLOAD = 256 * 1024, OPEN_MS = 10000, AUTH_MS = 10000, PING_MS = 30000, PONG_MS = 10000;
const BACKOFF = { min: 1000, max: 60000, unauthorized: 300000 };
const EMPTY = new Set(['', 'unknown', 'unavailable', 'none', 'null']);

class DoorbellError extends Error { constructor(code) { super(code); this.code = code; } }

/** Validate the "doorbell" block. Returns null when the block is absent or switched off. */
function parseDoorbellBlock(block) {
    if (block === undefined || block === null) return null;
    if (typeof block !== 'object' || Array.isArray(block)) throw new DoorbellError('config-invalid');
    if (block.enabled === false) return null;
    const list = (value, kind) => {
        if (value === undefined) return [];
        if (!Array.isArray(value) || value.length > MAX_ENTITIES) throw new DoorbellError('config-invalid');
        return value.map(item => {
            if (!item || typeof item !== 'object' || typeof item.entity !== 'string' || !ENTITY.test(item.entity)) throw new DoorbellError('config-invalid');
            if (item.label !== undefined && (typeof item.label !== 'string' || !LABEL.test(item.label))) throw new DoorbellError('config-invalid');
            // Only doorbells share a key with other sources (Frigate); a parcel never suppresses a visitor.
            const key = item.key ?? (kind === 'doorbell' ? DEFAULT_KEY : null);
            if (key !== null && (typeof key !== 'string' || !KEY.test(key))) throw new DoorbellError('config-invalid');
            return { entity: item.entity, label: item.label?.trim() || '', key, kind };
        });
    };
    const entities = [...list(block.doorbells, 'doorbell'), ...list(block.parcels, 'parcel')];
    if (!entities.length || new Set(entities.map(e => e.entity)).size !== entities.length) throw new DoorbellError('config-invalid');
    const cooldown = block.cooldownSeconds ?? 60;
    if (!Number.isFinite(cooldown) || cooldown < 0 || cooldown > 86400) throw new DoorbellError('config-invalid');
    let quiet = null;
    if (block.quietHours !== undefined) {
        const q = block.quietHours;
        if (!q || typeof q.start !== 'string' || typeof q.end !== 'string' || !TIME.test(q.start) || !TIME.test(q.end)) throw new DoorbellError('config-invalid');
        const minutes = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
        quiet = { start: minutes(q.start), end: minutes(q.end) };
    }
    return { entities, cooldownMs: cooldown * 1000, quiet };
}

/** Same url and token as the Home Assistant skill, plus the doorbell block. Null: not set up. */
function loadDoorbellConfig(file = DEFAULT_CONFIG, { fsImpl = fs, platform = process.platform } = {}) {
    const base = core.loadHomeAssistantConfig(file, { fsImpl, platform }); // refuses a group/world-readable file
    if (!base) return null;
    let data;
    try { data = JSON.parse(fsImpl.readFileSync(file, 'utf8')); } catch { throw new DoorbellError('config-invalid'); }
    const doorbell = parseDoorbellBlock(data.doorbell);
    return doorbell ? { url: base.url, token: base.token, ...doorbell } : null;
}

const websocketUrl = url => { const u = new URL(url); u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:'; u.pathname = u.pathname.replace(/\/$/, '') + '/api/websocket'; return u.toString(); };

/**
 * The private-host check, with the addresses it checked. The socket is then pinned to those addresses,
 * so a name cannot resolve to something else between the check and the connection (DNS rebinding).
 */
async function checkedEndpoint(url, { allowRemote = false, lookup } = {}) {
    let addresses = null;
    const resolve = lookup || (host => dns.lookup(host, { all: true }));
    const refusal = await endpointRefusal(url, { allowRemote, lookup: async host => (addresses = await resolve(host)) });
    if (refusal) return { refusal };
    if (!addresses) return { refusal: null, lookup: null }; // an IP literal or localhost: nothing to rebind
    const list = addresses.map(a => ({ address: a.address, family: a.family || (net.isIPv6(a.address) ? 6 : 4) }));
    return { refusal: null, lookup: (_host, options, callback) => { const cb = typeof options === 'function' ? options : callback; (options && options.all) ? cb(null, list) : cb(null, list[0].address, list[0].family); } };
}

/** Quiet hours in local time; start > end wraps midnight; start == end is never quiet. */
function inQuietHours(quiet, date) {
    if (!quiet || quiet.start === quiet.end) return false;
    const m = date.getHours() * 60 + date.getMinutes();
    return quiet.start < quiet.end ? m >= quiet.start && m < quiet.end : m >= quiet.start || m < quiet.end;
}

const number = s => (typeof s === 'string' && /^-?\d{1,9}(\.\d{1,3})?$/.test(s.trim()) ? Number(s) : null);
const usable = s => typeof s === 'string' && s.length <= 255 && !EMPTY.has(s.trim().toLowerCase());
const text = s => typeof s === 'string' ? s.trim().toLowerCase() : '';

/**
 * Does this state change mean "someone rang / a parcel arrived"? from/to are untrusted state strings
 * (Home Assistant's own state field); an unknown or unavailable side is startup or an outage, never an event.
 */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})?$/;
const FRESH_MS = 60000, WALL_MS = 10 * 60000;
/** The first press of an event entity after startup: unknown (or empty) to a timestamp state. */
function isFirstPress(kind, from, to, domain) {
    return domain === 'event' && kind === 'doorbell' && usable(to) && to.length <= 40 && TIMESTAMP.test(to) && typeof from === 'string' && ['unknown', ''].includes(text(from));
}
/**
 * Only that first press is checked for freshness, so an old press restored after a restart stays silent.
 * The press time is compared with the same change's last_changed (both from Home Assistant's clock, so a
 * clock difference with this machine does not matter); the wall clock is only a generous backstop.
 */
function firstPressStale(to, lastChanged, now) {
    const at = Date.parse(to);
    if (!Number.isFinite(at)) return true;
    const changed = typeof lastChanged === 'string' && lastChanged.length <= 40 ? Date.parse(lastChanged) : NaN;
    if (Number.isFinite(changed) && Math.abs(changed - at) > FRESH_MS) return true;
    return Math.abs(now - at) > WALL_MS;
}
function isEvent(kind, from, to, domain) {
    if (isFirstPress(kind, from, to, domain)) return true;
    if (!usable(to) || !usable(from) || from === to) return false;
    if (['on', 'off'].includes(text(to))) return text(to) === 'on' && text(from) === 'off'; // binary_sensor
    if (kind === 'doorbell') return true; // event entity (state is a timestamp) or a sensor: any real change is a press
    const a = number(from), b = number(to);
    if (a !== null && b !== null) return b > a; // parcel count went up
    return /^delivered$/.test(text(to)); // tracking sensor reaching its delivered state
}

function announcementText(entry) {
    if (entry.kind === 'doorbell') return `Someone's at the ${entry.label || 'door'}`;
    return entry.label ? `A parcel has been delivered to the ${entry.label}` : 'A parcel has been delivered';
}

/** Read-only watcher. `announce(text, key)` is given fixed text and the shared dedupe key. */
class DoorbellWatcher {
    constructor({ file = DEFAULT_CONFIG, load = loadDoorbellConfig, announce, logger, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, WebSocketImpl = WebSocket, allowRemote = () => false, lookup, random = Math.random } = {}) {
        Object.assign(this, { file, load, announce, logger, now, setTimer, clearTimer, WebSocketImpl, allowRemote, lookup, random });
        this.attempt = 0; this.lastAt = new Map(); this.stopped = true; this.timers = new Set(); this.generation = 0; this.lastCode = null;
    }
    log(code, extra) { this.logger?.write('info', 'doorbell.' + code, extra); }
    /** doorbell.config once per distinct state, not on every attempt. */
    logConfig(code) { if (this.configCode !== code) { this.configCode = code; this.log('config', { code }); } }
    start() { if (!this.stopped) return; this.stopped = false; this.attempt = 0; this.lastCode = null; this.generation++; void this.connect(this.generation); }
    stop() { this.stopped = true; this.generation++; for (const t of this.timers) this.clearTimer(t); this.timers.clear(); this.close(); }
    close() { const ws = this.ws; this.ws = null; try { ws?.removeAllListeners?.(); ws?.on?.('error', () => {}); ws?.terminate?.(); } catch { /* already closed */ } }
    timer(fn, ms) { const t = this.setTimer(() => { this.timers.delete(t); fn(); }, ms); t.unref?.(); this.timers.add(t); return t; }
    /** Reconnect with exponential backoff and jitter; a rejected token waits much longer. */
    retry(code) {
        if (this.stopped) return;
        this.close();
        const base = ['unauthorized', 'not-configured', 'config-invalid', 'config-not-private'].includes(code) ? BACKOFF.unauthorized : Math.min(BACKOFF.max, BACKOFF.min * 2 ** Math.min(this.attempt, 16));
        this.attempt++;
        const delay = base * (0.75 + this.random() * 0.5);
        // The same problem repeating is logged once, not on every attempt.
        if (this.lastCode !== code) { this.log('retry', { code, attempt: this.attempt }); this.lastCode = code; }
        this.timer(() => void this.connect(this.generation), delay);
    }
    async connect(generation = this.generation) {
        if (this.stopped || generation !== this.generation) return;
        let config;
        try { config = this.load(this.file); } catch (error) { this.logConfig(error.code || 'config-invalid'); return this.retry('config-invalid'); }
        if (!config) { this.logConfig('not-configured'); return this.retry('not-configured'); }
        this.configCode = null;
        const checked = await checkedEndpoint(config.url, { allowRemote: this.allowRemote(), lookup: this.lookup });
        const refusal = checked.refusal;
        if (this.stopped || generation !== this.generation) return;
        if (refusal) { this.log('refused', { code: refusal }); return this.retry(refusal); }
        this.close();
        this.session(config, checked.lookup);
    }
    session(config, pinned) {
        const byEntity = new Map(config.entities.map(e => [e.entity, e]));
        let ws, authed = false, authSent = false, subscribed = false, id = 0, subId = null, pong = null, pingId = null, stable = null;
        try {
            ws = new this.WebSocketImpl(websocketUrl(config.url), { followRedirects: false, handshakeTimeout: OPEN_MS, maxPayload: MAX_PAYLOAD, perMessageDeflate: false, ...(pinned ? { lookup: pinned } : {}) });
        } catch { return this.retry('connect-failed'); }
        this.ws = ws;
        const fail = code => { if (stable) { this.clearTimer(stable); this.timers.delete(stable); stable = null; } if (this.ws === ws) this.retry(code); };
        const authTimer = this.timer(() => fail('auth-timeout'), OPEN_MS + AUTH_MS);
        const send = message => ws.send(JSON.stringify(message)); // only auth, subscribe_trigger and ping, see below
        const heartbeat = () => {
            if (this.stopped || this.ws !== ws) return;
            pong = this.timer(() => fail('ping-timeout'), PONG_MS);
            pingId = ++id;
            send({ id: pingId, type: 'ping' });
        };
        ws.on('error', () => fail('connect-failed'));
        ws.on('close', () => fail('closed'));
        ws.on('message', (raw, isBinary) => {
            if (isBinary) return;
            let msg;
            try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
            if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
            if (msg.type === 'auth_required') { if (!authSent) { authSent = true; send({ type: 'auth', access_token: config.token }); } return; }
            if (msg.type === 'auth_invalid') { this.log('auth', { code: 'unauthorized' }); return fail('unauthorized'); }
            if (msg.type === 'auth_ok' && !authed) {
                authed = true; this.clearTimer(authTimer); this.timers.delete(authTimer);
                subId = ++id;
                // One state trigger over the chosen entity ids only. Nothing else is subscribed.
                send({ id: subId, type: 'subscribe_trigger', trigger: { platform: 'state', entity_id: [...byEntity.keys()] } });
                return;
            }
            if (!authed) return;
            if (msg.type === 'result' && msg.id === subId) {
                if (msg.success === true) { subscribed = true; this.log('connected'); this.timer(heartbeat, PING_MS); stable = this.timer(() => { this.attempt = 0; this.lastCode = null; }, STABLE_MS); }
                else fail('subscribe-failed');
                return;
            }
            if (msg.type === 'pong' && pingId !== null && msg.id === pingId) { pingId = null; if (pong) { this.clearTimer(pong); this.timers.delete(pong); pong = null; } this.timer(heartbeat, PING_MS); return; }
            if (msg.type === 'event' && subscribed && msg.id === subId) this.onTrigger(msg.event, byEntity, config);
        });
    }
    onTrigger(event, byEntity, config) {
        const trigger = event?.variables?.trigger;
        const entityId = trigger?.entity_id;
        const entry = typeof entityId === 'string' ? byEntity.get(entityId) : null; // only the chosen ids
        if (!entry) return;
        const from = trigger.from_state?.state, to = trigger.to_state?.state;
        const domain = entry.entity.split('.')[0];
        if (!isEvent(entry.kind, from, to, domain)) return;
        if (isFirstPress(entry.kind, from, to, domain) && firstPressStale(to, trigger.to_state?.last_changed, this.now())) return void this.log('suppressed', { code: 'stale' });
        const now = this.now();
        if (inQuietHours(config.quiet, new Date(now))) return void this.log('suppressed', { code: 'quiet-hours' });
        const last = this.lastAt.get(entry.entity);
        if (last !== undefined && now - last < config.cooldownMs) return void this.log('suppressed', { code: 'cooldown' });
        const sent = this.announce(announcementText(entry), entry.key, { urgent: entry.kind === 'doorbell' });
        if (sent !== false) this.lastAt.set(entry.entity, now); // a refused announcement does not start a cooldown
        this.log(sent === false ? 'suppressed' : 'announced', { code: sent === false ? 'not-announced' : entry.kind });
    }
}

/** One-shot check for Settings: connects, authenticates, then closes. Resolves to a short status code. */
function probe({ file = DEFAULT_CONFIG, load = loadDoorbellConfig, WebSocketImpl = WebSocket, allowRemote = () => false, lookup, timeoutMs = 8000 } = {}) {
    return new Promise(async resolve => {
        let config;
        try { config = load(file); } catch (error) { return resolve(error.code || 'config-invalid'); }
        if (!config) return resolve('not-configured');
        const checked = await checkedEndpoint(config.url, { allowRemote: allowRemote(), lookup });
        if (checked.refusal) return resolve(checked.refusal);
        let ws, done = false;
        const finish = code => { if (done) return; done = true; clearTimeout(timer); try { ws?.removeAllListeners?.(); ws?.on?.('error', () => {}); ws?.terminate?.(); } catch { /* closed */ } resolve(code); };
        const timer = setTimeout(() => finish('timeout'), timeoutMs);
        try { ws = new WebSocketImpl(websocketUrl(config.url), { followRedirects: false, handshakeTimeout: timeoutMs, maxPayload: MAX_PAYLOAD, ...(checked.lookup ? { lookup: checked.lookup } : {}) }); } catch { return finish('unreachable'); }
        ws.on('error', () => finish('unreachable'));
        ws.on('close', () => finish('unreachable'));
        ws.on('message', raw => {
            let msg; try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
            if (msg?.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: config.token }));
            else if (msg?.type === 'auth_ok') finish('ok');
            else if (msg?.type === 'auth_invalid') finish('unauthorized');
        });
    });
}

/** Settings → Connections registry entry (see docs/HOME-ASSISTANT.adoc). Fields live in the private file. */
const connectionDescriptor = {
    id: 'ha-doorbell',
    name: 'Doorbell and parcels (Home Assistant)',
    description: "Announces \"Someone's at the door\" and \"A parcel has been delivered\" from the Home Assistant entities you choose. Read only; uses the Home Assistant address and token.",
    docs: 'docs/HOME-ASSISTANT.adoc',
    fields: [
        { key: 'doorbell.doorbells', label: 'Doorbell entities (id and label)', type: 'list', secret: false },
        { key: 'doorbell.parcels', label: 'Parcel entities (id and label)', type: 'list', secret: false },
        { key: 'doorbell.cooldownSeconds', label: 'Cooldown per entity (seconds)', type: 'number', secret: false, default: 60 },
        { key: 'doorbell.quietHours', label: 'Quiet hours (start and end, HH:MM)', type: 'object', secret: false }
    ],
    probe
};

module.exports = { DoorbellWatcher, DoorbellError, loadDoorbellConfig, parseDoorbellBlock, inQuietHours, isEvent, firstPressStale, announcementText, websocketUrl, checkedEndpoint, probe, connectionDescriptor, DEFAULT_CONFIG };
