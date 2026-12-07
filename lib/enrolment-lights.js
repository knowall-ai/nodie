/**
 * Room lights for guided enrolment (Electron main process).
 *
 * If a face is too dark to learn and a room has been chosen in Settings, the lights of that one
 * Home Assistant area are turned up for the face step and then put back exactly as they were:
 * on/off, brightness and colour or colour temperature.
 *
 * Safety:
 * - Only `light.*` entities whose Home Assistant area is the configured room are touched, and only
 *   those the Home Assistant skill would itself allow (its exclude list and risk check apply).
 * - The original state is written to an owner-only file before anything is changed, so a crash or
 *   a kill is put right at the next start (`recover()`); `restore()` is safe to call repeatedly.
 * - The Home Assistant token never leaves the client in the main process.
 */
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const DEFAULT_FILE = path.join(os.homedir(), '.config/nodie/events/enrolment-lights.json');
const MAX_LIGHTS = 12;
const ENTITY_ID = /^light\.[a-z0-9_]{1,120}$/;
// One colour description per Home Assistant colour mode; restoring sends exactly one of them.
const COLOUR = { color_temp: 'color_temp_kelvin', hs: 'hs_color', xy: 'xy_color', rgb: 'rgb_color', rgbw: 'rgbw_color', rgbww: 'rgbww_color' };
const fold = value => String(value ?? '').trim().toLocaleLowerCase();
const numbers = (value, length) => Array.isArray(value) && value.length === length && value.every(Number.isFinite);
const colourOK = (key, value) => key === 'color_temp_kelvin' ? Number.isFinite(value) && value >= 1000 && value <= 12000
    : numbers(value, { hs_color: 2, xy_color: 2, rgb_color: 3, rgbw_color: 4, rgbww_color: 5 }[key]);

/** What one light was doing, from its Home Assistant state. Only fields that can be sent back. */
function snapshot(entity) {
    const a = entity.attributes || {}, saved = { id: entity.id, on: entity.state === 'on' };
    if (!saved.on) return saved;
    if (Number.isFinite(a.brightness)) saved.brightness = Math.max(1, Math.min(255, Math.round(a.brightness)));
    const key = COLOUR[a.color_mode];
    if (key && colourOK(key, a[key])) saved.colour = [key, a[key]];
    if (typeof a.effect === 'string' && a.effect && a.effect.length <= 60 && fold(a.effect) !== 'none') saved.effect = a.effect;
    return saved;
}
/** The service call that returns a light to its snapshot. */
function restoreCall(saved) {
    if (!saved.on) return ['turn_off', { entity_id: saved.id }];
    const data = { entity_id: saved.id };
    if (saved.brightness) data.brightness = saved.brightness;
    if (saved.colour) data[saved.colour[0]] = saved.colour[1];
    if (saved.effect) data.effect = saved.effect;
    return ['turn_on', data];
}
/** The service call that lights a face well: full brightness, neutral white where the light can. */
function brightenCall(entity) {
    const modes = Array.isArray(entity.attributes?.supported_color_modes) ? entity.attributes.supported_color_modes : [];
    const data = { entity_id: entity.id };
    if (modes.some(mode => mode !== 'onoff')) data.brightness = 255;
    if (modes.includes('color_temp')) data.color_temp_kelvin = 4000;
    return ['turn_on', data];
}
const savedOK = s => s && typeof s === 'object' && ENTITY_ID.test(s.id) && typeof s.on === 'boolean'
    && (s.brightness === undefined || (Number.isInteger(s.brightness) && s.brightness >= 1 && s.brightness <= 255))
    && (s.colour === undefined || (Array.isArray(s.colour) && s.colour.length === 2 && Object.values(COLOUR).includes(s.colour[0]) && colourOK(s.colour[0], s.colour[1])))
    && (s.effect === undefined || (typeof s.effect === 'string' && s.effect.length <= 60));

class RoomLights {
    /**
     * @param client  () => HomeAssistant client or null (unmute-service/home-assistant.cjs)
     * @param room    () => the configured room name ('' when none is chosen)
     */
    constructor({ client, room, file = DEFAULT_FILE, logger } = {}) {
        Object.assign(this, { client, room, file, logger });
        this.saved = null; this.work = Promise.resolve();
    }
    ha() { try { return this.client?.() || null; } catch { return null; } }
    name() { try { return String(this.room?.() ?? '').trim().slice(0, 60); } catch { return ''; } }
    /** True when a room is chosen and Home Assistant is set up; says nothing about reachability. */
    available() { return Boolean(this.name() && this.ha()); }
    /** Lights changed and not yet put back. */
    get pending() { return Boolean(this.saved) || this.active > 0; }
    /** One operation at a time, so a restore can never overtake the change it undoes. */
    queue(operation) {
        this.active = (this.active || 0) + 1;
        const next = this.work.then(operation, operation).finally(() => { this.active--; });
        this.work = next.catch(() => {});
        return next;
    }
    log(event, detail) { try { this.logger?.write('info', 'enrolment.lights', { event, ...detail }); } catch { /* logging never breaks a restore */ } }

    /** Rooms that have at least one light Nodie may change, for Settings. Names are untrusted labels. */
    async rooms() {
        const ha = this.ha();
        if (!ha) return { configured: false, rooms: [] };
        try {
            const names = new Map();
            for (const e of await ha.discover()) if (this.allowed(ha, e) && e.area && !names.has(fold(e.area))) names.set(fold(e.area), e.area);
            return { configured: true, rooms: [...names.values()].sort((a, b) => a.localeCompare(b)).slice(0, 40) };
        } catch { return { configured: true, rooms: [], unreachable: true }; }
    }
    allowed(ha, e) { return e.domain === 'light' && ENTITY_ID.test(e.id) && !['unavailable', 'unknown'].includes(e.state) && ha.risk(e) === null; }
    async lights(ha) {
        const room = fold(this.name());
        return (await ha.discover({ fresh: true })).filter(e => this.allowed(ha, e) && fold(e.area) === room).slice(0, MAX_LIGHTS);
    }
    /**
     * Turn the room's lights up. Resolves to 'brightened', or 'none' when there is nothing to do
     * (no room, no Home Assistant, no lights there, or Home Assistant did not answer). Never throws.
     */
    brighten() {
        return this.queue(async () => {
            if (this.saved) return 'brightened';
            const ha = this.ha();
            if (!ha || !this.name()) return 'none';
            let lights;
            try { lights = await this.lights(ha); } catch { this.log('unreachable'); return 'none'; }
            if (!lights.length) return 'none';
            const saved = { room: this.name(), at: Date.now(), lights: lights.map(snapshot) };
            // On disk before the first change: whatever happens next, the way back is known.
            try { await this.write(saved); } catch { this.log('not-saved'); return 'none'; }
            this.saved = saved;
            const results = await Promise.allSettled(lights.map(e => { const [service, data] = brightenCall(e); return ha.api(`/api/services/light/${service}`, { method: 'POST', body: data }); }));
            const changed = results.filter(r => r.status === 'fulfilled').length;
            this.log('brightened', { lights: lights.length, changed });
            if (!changed) { await this.putBack(ha); return 'none'; }
            return 'brightened';
        });
    }
    /** Put every light back as it was. Safe to call at any time, any number of times. Never throws. */
    restore() {
        return this.queue(async () => {
            if (!this.saved) return 'nothing';
            const ha = this.ha();
            if (!ha) { this.log('restore-waiting'); return 'failed'; }
            return this.putBack(ha);
        });
    }
    async putBack(ha) {
        const saved = this.saved;
        let failed = saved.lights;
        // Two tries: a hub that has just been told to change can refuse the next call.
        for (let attempt = 0; attempt < 2 && failed.length; attempt++) {
            const results = await Promise.allSettled(failed.map(light => { const [service, data] = restoreCall(light); return ha.api(`/api/services/light/${service}`, { method: 'POST', body: data }); }));
            failed = failed.filter((_, i) => results[i].status === 'rejected');
        }
        this.log('restored', { lights: saved.lights.length, failed: failed.length });
        if (failed.length) {
            // Keep what is still wrong, in memory and on disk, for the next call or the next start.
            this.saved = { ...saved, lights: failed };
            await this.write(this.saved).catch(() => {});
            return 'failed';
        }
        this.saved = null;
        await fs.rm(this.file, { force: true }).catch(() => {});
        return 'restored';
    }
    /** At start-up: finish a restore that a crash, a kill or a power cut interrupted. Never throws. */
    recover() {
        return this.queue(async () => {
            if (this.saved) return 'pending';
            let data;
            try { data = JSON.parse(await fs.readFile(this.file, 'utf8')); } catch { return 'nothing'; }
            if (!data || !Array.isArray(data.lights) || !data.lights.length || data.lights.length > MAX_LIGHTS || !data.lights.every(savedOK)) { await fs.rm(this.file, { force: true }).catch(() => {}); return 'nothing'; }
            this.saved = { room: String(data.room ?? '').slice(0, 60), at: Number(data.at) || 0, lights: data.lights };
            const ha = this.ha();
            return ha ? this.putBack(ha) : 'failed';
        });
    }
    async write(saved) {
        await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const temp = `${this.file}.${process.pid}.tmp`;
        try { await fs.writeFile(temp, JSON.stringify(saved), { mode: 0o600 }); await fs.rename(temp, this.file); }
        finally { await fs.rm(temp, { force: true }).catch(() => {}); }
    }
}
module.exports = { RoomLights, snapshot, restoreCall, brightenCall, DEFAULT_FILE, MAX_LIGHTS };
