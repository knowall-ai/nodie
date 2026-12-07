/**
 * Read-only Immich photo library for the TV slideshow ("Nodie, show photos from last Christmas").
 * Runs only in the Electron main process: the API key never reaches the renderer, the Unmute
 * container, the model or the logs, and images are passed to her window as bytes, never cached to disk.
 *
 * Shared-TV privacy, all fail-closed:
 *  - Only albums the owner lists in the private config ("Family albums") are searched; every asset
 *    is checked to be in one of them before it is shown, so a server that ignores the album filter
 *    shows nothing rather than the whole library.
 *  - Archived, locked, hidden, trashed and offline assets are never shown, and only still images.
 *  - Face-name searches only for people the owner enabled; a known but not-enabled person is refused.
 *  - Immich must be on this machine or the home network (lib/ai-endpoints.js) unless
 *    NODIE_ALLOW_REMOTE_AI=1, every request uses redirect:'error', a timeout and a size cap.
 *  - The API key must be read-only: when Immich reports its permissions (GET /api/api-keys/me), a
 *    key with "all" or any permission beyond reading and viewing is refused.
 * Every Immich field is validated; captions are display-only text and are never spoken or sent to the model.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const NodieNames = require('../modules/name-variants');

const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.config/nodie/immich.json');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const API_KEY = /^[A-Za-z0-9_\-]{20,128}$/;
// Permissions a key may carry. Anything else (including "all") means the key could change or export the library.
const READ_ONLY_PERMISSIONS = new Set(['asset.read', 'asset.view', 'album.read', 'person.read', 'apiKey.read', 'server.about', 'timeline.read', 'tag.read', 'memory.read']);
const MAX_ALBUMS = 10, MAX_PEOPLE = 20, MAX_PHOTOS = 60, PER_ALBUM = 40;
const MAX_JSON = 4_000_000, MAX_IMAGE = 8_000_000;
const IMAGE_TYPES = { 'image/jpeg': 'jpeg', 'image/webp': 'webp', 'image/png': 'png' };

class ImmichError extends Error { constructor(code) { super(code); this.code = code; } }

const clean = (value, max) => {
    if (typeof value !== 'string') return undefined;
    const text = value.replace(/[\u0000-\u001f\u007f<>`]/g, ' ').replace(/[​-‏‪-‮⁦-⁩﻿]/g, '').replace(/\s+/g, ' ').trim();
    if (!text) return undefined;
    return text.length > max ? text.slice(0, max - 1).trimEnd() + '…' : text;
};
const fold = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const nameList = (value, max) => {
    if (value == null) return [];
    if (!Array.isArray(value) || value.length > max) throw new ImmichError('invalid-config');
    const out = value.map(v => typeof v === 'string' ? clean(v, 80) : undefined);
    if (out.some(v => !v)) throw new ImmichError('invalid-config');
    return [...new Set(out)];
};

/** Validate the config object; errors never echo the key. */
function validConfig(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ImmichError('invalid-config');
    let url;
    try { url = new URL(raw.url); } catch { throw new ImmichError('invalid-config'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new ImmichError('invalid-config');
    if (typeof raw.apiKey !== 'string' || !API_KEY.test(raw.apiKey)) throw new ImmichError('invalid-config');
    const albums = nameList(raw.albums, MAX_ALBUMS), people = nameList(raw.people, MAX_PEOPLE);
    if (raw.smartSearch !== undefined && typeof raw.smartSearch !== 'boolean') throw new ImmichError('invalid-config');
    const seconds = raw.slideSeconds ?? 8;
    if (!Number.isInteger(seconds) || seconds < 4 || seconds > 60) throw new ImmichError('invalid-config');
    const base = url.toString().replace(/\/+$/, '').replace(/\/api$/, '');
    return Object.freeze({ url: base, apiKey: raw.apiKey, albums, people, smartSearch: raw.smartSearch !== false, slideSeconds: seconds });
}

/** Read the private config (IMMICH_CONFIG_PATH or ~/.config/nodie/immich.json); null when absent. */
function loadConfig(file = DEFAULT_CONFIG_PATH, { fsImpl = fs, platform = process.platform } = {}) {
    let stat;
    try { stat = fsImpl.statSync(file); } catch { return null; }
    if (!stat.isFile() || stat.size > 8192) throw new ImmichError('invalid-config');
    if (platform !== 'win32' && (stat.mode & 0o077)) throw new ImmichError('not-private');
    let raw;
    try { raw = JSON.parse(fsImpl.readFileSync(file, 'utf8')); } catch { throw new ImmichError('invalid-config'); }
    return validConfig(raw);
}

/** Read a response body, refusing more than `max` bytes even when Content-Length lies or is missing. */
async function readCapped(response, max) {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > max) { await response.body?.cancel().catch(() => {}); throw new ImmichError('oversized'); }
    if (!response.body) return new Uint8Array(0);
    const reader = response.body.getReader(), parts = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) { await reader.cancel().catch(() => {}); throw new ImmichError('oversized'); }
        parts.push(value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.byteLength; }
    return out;
}

/** The image kind from its first bytes, so a mislabelled or hostile body is never shown. */
function sniffImage(bytes) {
    if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
    if (bytes.length > 12 && String.fromCharCode(...bytes.slice(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.slice(8, 12)) === 'WEBP') return 'image/webp';
    return null;
}

/** Fail-closed: an asset is shown only when Immich says plainly it is an ordinary, visible, live still image. */
function showable(asset) {
    if (!asset || typeof asset !== 'object' || typeof asset.id !== 'string' || !UUID.test(asset.id)) return false;
    if (asset.type !== 'IMAGE' || asset.isTrashed !== false || asset.isOffline === true) return false;
    if (typeof asset.visibility === 'string') return asset.visibility === 'timeline' && asset.isArchived !== true;
    // Servers before the visibility field: only an explicit isArchived false counts.
    return asset.isArchived === false;
}

/** Display-only caption: the date taken and the place, from validated fields. */
function caption(asset) {
    const when = Date.parse(asset.localDateTime || asset.exifInfo?.dateTimeOriginal || asset.fileCreatedAt || '');
    const date = Number.isFinite(when) ? new Date(when).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : undefined;
    const exif = asset.exifInfo && typeof asset.exifInfo === 'object' ? asset.exifInfo : {};
    const place = [clean(exif.city, 40), clean(exif.state, 40), clean(exif.country, 40)].filter(Boolean).slice(0, 2).join(', ') || undefined;
    return [date, place].filter(Boolean).join(' · ') || '';
}
const takenAt = asset => { const t = Date.parse(asset.localDateTime || asset.fileCreatedAt || ''); return Number.isFinite(t) ? t : 0; };

class Immich {
    /**
     * config(): the validated config or null; endpointCheck(url): null when the host is allowed,
     * else a code (lib/ai-endpoints.js endpointRefusal).
     */
    constructor({ config, fetchImpl = fetch, endpointCheck, timeoutMs = 5000, imageTimeoutMs = 10000 } = {}) {
        this.settings = typeof config === 'function' ? config : () => config;
        Object.assign(this, { fetch: fetchImpl, endpointCheck, timeoutMs, imageTimeoutMs });
        this.verified = null; // { key fingerprint, at } of the last successful permission check
    }
    async request(cfg, pathname, { method = 'GET', body, image = false, signal } = {}) {
        const url = cfg.url + '/api' + pathname;
        const timeout = AbortSignal.timeout(image ? this.imageTimeoutMs : this.timeoutMs);
        let response;
        try {
            response = await this.fetch(url, { method, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                headers: { 'x-api-key': cfg.apiKey, Accept: image ? 'image/jpeg, image/webp, image/png' : 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
                ...(body ? { body: JSON.stringify(body) } : {}) });
        } catch { throw new ImmichError(signal?.aborted ? 'cancelled' : 'unreachable'); }
        if (response.status === 401) { await response.body?.cancel().catch(() => {}); throw new ImmichError('auth'); }
        if (response.status === 403) { await response.body?.cancel().catch(() => {}); throw new ImmichError('forbidden'); }
        if (response.status === 404) { await response.body?.cancel().catch(() => {}); throw new ImmichError('not-found'); }
        if (response.status === 400) { await response.body?.cancel().catch(() => {}); throw new ImmichError('rejected'); }
        if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new ImmichError('http'); }
        if (image) {
            const declared = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
            if (!IMAGE_TYPES[declared]) { await response.body?.cancel().catch(() => {}); throw new ImmichError('invalid-response'); }
            const bytes = await readCapped(response, MAX_IMAGE);
            const type = sniffImage(bytes);
            if (!type) throw new ImmichError('invalid-response');
            return { bytes, type };
        }
        const raw = new TextDecoder().decode(await readCapped(response, MAX_JSON));
        try { return JSON.parse(raw); } catch { throw new ImmichError('invalid-response'); }
    }
    /** The config, after the local-network check and (once per key) the read-only permission check. */
    async ready(signal) {
        const cfg = this.settings();
        if (!cfg) throw new ImmichError('not-configured');
        const refused = this.endpointCheck ? await this.endpointCheck(cfg.url) : null;
        if (refused) throw new ImmichError(refused === 'remote-host' ? 'remote-host' : 'unreachable');
        if (this.verified !== cfg.apiKey) {
            let key = null;
            try { key = await this.request(cfg, '/api-keys/me', { signal }); }
            catch (error) {
                // Older servers have no introspection (404); a narrow key may not read itself (403). Both are allowed.
                if (!['not-found', 'forbidden', 'rejected'].includes(error.code)) throw error;
            }
            if (key !== null) {
                const permissions = key?.permissions;
                if (!Array.isArray(permissions) || permissions.some(p => typeof p !== 'string' || !READ_ONLY_PERMISSIONS.has(p))) throw new ImmichError('key-too-broad');
            }
            this.verified = cfg.apiKey;
        }
        return cfg;
    }
    /** Whitelisted albums that exist, as {id}. Names match case-insensitively; ids match exactly. */
    async albums(cfg, signal) {
        if (!cfg.albums.length) throw new ImmichError('no-albums');
        const list = await this.request(cfg, '/albums', { signal });
        if (!Array.isArray(list)) throw new ImmichError('invalid-response');
        const wanted = new Set(cfg.albums.map(fold));
        const ids = list.filter(a => a && typeof a.id === 'string' && UUID.test(a.id) && (wanted.has(fold(a.id)) || (typeof a.albumName === 'string' && wanted.has(fold(a.albumName))))).map(a => a.id.toLowerCase());
        if (!ids.length) throw new ImmichError('no-albums');
        return [...new Set(ids)].slice(0, MAX_ALBUMS);
    }
    /** Immich people (not hidden) as {id, name}; [] when the key may not read people. */
    async people(cfg, signal) {
        let data;
        try { data = await this.request(cfg, '/people?withHidden=false&size=500', { signal }); }
        catch (error) { if (['forbidden', 'not-found'].includes(error.code)) return []; throw error; }
        const list = Array.isArray(data?.people) ? data.people : [];
        return list.filter(p => p && typeof p.id === 'string' && UUID.test(p.id) && p.isHidden !== true && typeof p.name === 'string' && clean(p.name, 80)).map(p => ({ id: p.id.toLowerCase(), name: clean(p.name, 80) }));
    }
    /**
     * Find showable photos for a parsed request {query?, from?, to?, people?: [spoken names]}.
     * Resolves { photos: [{id, caption}], total } or throws an ImmichError code.
     */
    async search(plan, { signal } = {}) {
        const cfg = await this.ready(signal);
        if (plan.query && !cfg.smartSearch) throw new ImmichError('smart-off');
        const [albumIds, everyone] = await Promise.all([this.albums(cfg, signal), plan.people?.length || plan.query ? this.people(cfg, signal) : []]);
        // Face-name search: only enabled people; a name Immich knows but the owner did not enable is refused.
        const enabled = new Set(cfg.people.map(fold));
        const personIds = [];
        for (const name of plan.people || []) {
            if (!enabled.has(fold(name))) throw new ImmichError('person-not-enabled');
            const match = everyone.filter(p => fold(p.name) === fold(name));
            if (!match.length) throw new ImmichError('person-unknown');
            personIds.push(match[0].id);
        }
        if (plan.query) {
            const words = ` ${fold(plan.query).replace(/[^\p{L}\p{N} ]/gu, ' ')} `;
            if (everyone.some(p => !enabled.has(fold(p.name)) && fold(p.name).length >= 2 && words.includes(` ${fold(p.name).replace(/[^\p{L}\p{N} ]/gu, ' ')} `))) throw new ImmichError('person-not-enabled');
        }
        const filters = { type: 'IMAGE', visibility: 'timeline', withExif: true, ...(personIds.length ? { personIds } : {}), ...(plan.from ? { takenAfter: plan.from.toISOString() } : {}), ...(plan.to ? { takenBefore: plan.to.toISOString() } : {}) };
        const seen = new Map();
        for (const albumId of albumIds) {
            const body = { ...filters, albumIds: [albumId], size: PER_ALBUM, ...(plan.query ? { query: plan.query } : { order: plan.from ? 'asc' : 'desc' }) };
            let data;
            try { data = await this.request(cfg, plan.query ? '/search/smart' : '/search/metadata', { method: 'POST', body, signal }); }
            catch (error) { throw new ImmichError(error.code === 'rejected' && plan.query ? 'smart-unavailable' : error.code); }
            const items = Array.isArray(data?.assets?.items) ? data.assets.items : null;
            if (!items) throw new ImmichError('invalid-response');
            for (const [rank, asset] of items.slice(0, PER_ALBUM).entries()) if (showable(asset) && !seen.has(asset.id.toLowerCase())) seen.set(asset.id.toLowerCase(), { id: asset.id.toLowerCase(), caption: caption(asset), at: takenAt(asset), rank });
        }
        let photos = [...seen.values()];
        // Smart search keeps Immich's relevance order (best of each album first); dates read best in time order.
        photos.sort(plan.query ? (a, b) => a.rank - b.rank : plan.from ? (a, b) => a.at - b.at : (a, b) => b.at - a.at);
        photos = photos.slice(0, MAX_PHOTOS);
        // A server that ignored the album filter would return the whole library: check one before trusting the rest.
        if (photos.length && !await this.inAlbums(cfg, photos[0].id, albumIds, signal)) throw new ImmichError('filter-unsupported');
        return { photos: photos.map(({ id, caption }) => ({ id, caption })), albumIds };
    }
    /** Is the asset in one of the allowed albums? (GET /api/albums?assetId=…) */
    async inAlbums(cfg, id, albumIds, signal) {
        const list = await this.request(cfg, `/albums?assetId=${encodeURIComponent(id)}`, { signal });
        return Array.isArray(list) && list.some(a => typeof a?.id === 'string' && albumIds.includes(a.id.toLowerCase()));
    }
    /** One slide's preview image, re-checked (still visible, still in an allowed album) just before it is fetched. */
    async image(id, albumIds, { signal } = {}) {
        if (typeof id !== 'string' || !UUID.test(id)) throw new ImmichError('invalid');
        const cfg = await this.ready(signal);
        const [asset, member] = await Promise.all([this.request(cfg, `/assets/${id}`, { signal }), this.inAlbums(cfg, id, albumIds, signal)]);
        if (!showable(asset) || asset.id.toLowerCase() !== id || !member) throw new ImmichError('not-showable');
        return this.request(cfg, `/assets/${id}/thumbnail?size=preview`, { image: true, signal });
    }
    /** Connection status for Settings: a code only. */
    async probe(signal) {
        try { const cfg = await this.ready(signal); await this.albums(cfg, signal); return { status: 'ok' }; }
        catch (error) { return { status: 'error', code: error instanceof ImmichError ? error.code : 'failed' }; }
    }
}

// ---- Spoken requests ------------------------------------------------------------------------
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const SEASONS = { spring: [2, 5], summer: [5, 8], autumn: [8, 11], fall: [8, 11], winter: [11, 14] }; // [first month, month after] from January = 0
const PHOTO_WORDS = '(?:photos?|photographs?|pictures?|pics|snaps|snapshots|slide ?show)';
const range = (from, to, label) => ({ from, to, label });
const titleCase = word => word[0].toUpperCase() + word.slice(1);

/**
 * Turn a date phrase in `text` into a local-time range. Returns { from, to, label, rest } with the
 * phrase removed from rest, or { rest: text } when there is none. "last Christmas" is the most
 * recent Christmas that has begun; "last June"/"last summer" the most recent one that has ended.
 */
function parseDates(text, now = new Date()) {
    const y = now.getFullYear(), m = now.getMonth();
    const day = (yy, mm, dd) => new Date(yy, mm, dd);
    const rules = [
        [/\b(?:(last|this) )?(christmas|xmas)(?: (\d{4}))?\b/, ([, which, , year]) => {
            const yy = year ? Number(year) : which === 'this' ? y : (now >= day(y, 11, 24) ? y : y - 1);
            return range(day(yy, 11, 24), day(yy, 11, 27), `Christmas ${yy}`);
        }],
        [/\b(?:(last|this) )?(spring|summer|autumn|fall|winter)(?: (\d{4}))?\b/, ([, which, season, year]) => {
            const [a, b] = SEASONS[season];
            let yy = year ? Number(year) : y;
            if (!year && which !== 'this') { while (day(yy, b, 1) > now) yy -= 1; }
            // "this winter" in January or February began last December; "winter 2020" is Dec 2020 to Feb 2021.
            else if (!year && season === 'winter' && m < 2) yy -= 1;
            const name = season === 'fall' ? 'autumn' : season;
            return range(day(yy, a, 1), day(yy, b, 1), season === 'winter' ? `winter ${yy}` : `${name} ${yy}`);
        }],
        [new RegExp(`\\b(?:(last|this) )?(${MONTHS.join('|')})(?: (\\d{4}))?\\b`), ([, which, month, year]) => {
            const mm = MONTHS.indexOf(month);
            let yy = year ? Number(year) : y;
            if (!year && which === 'last') { while (day(yy, mm + 1, 1) > now) yy -= 1; }
            else if (!year && which !== 'this' && mm > m) yy -= 1;
            return range(day(yy, mm, 1), day(yy, mm + 1, 1), `${titleCase(month)} ${yy}`);
        }],
        [/\b(last|this) year\b/, ([, which]) => { const yy = which === 'last' ? y - 1 : y; return range(day(yy, 0, 1), day(yy + 1, 0, 1), String(yy)); }],
        [/\b(last|this) month\b/, ([, which]) => { const mm = which === 'last' ? m - 1 : m; const start = day(y, mm, 1); return range(start, day(start.getFullYear(), start.getMonth() + 1, 1), `${MONTHS[start.getMonth()].replace(/^./, c => c.toUpperCase())} ${start.getFullYear()}`); }],
        [/\blast weekend\b/, () => { const sat = day(y, m, now.getDate() - ((now.getDay() + 1) % 7 || 7)); return range(sat, day(sat.getFullYear(), sat.getMonth(), sat.getDate() + 2), 'last weekend'); }],
        [/\b(last|this) week\b/, ([, which]) => { const monday = day(y, m, now.getDate() - ((now.getDay() + 6) % 7) - (which === 'last' ? 7 : 0)); return range(monday, day(monday.getFullYear(), monday.getMonth(), monday.getDate() + 7), `${which} week`); }],
        [/\byesterday\b/, () => range(day(y, m, now.getDate() - 1), day(y, m, now.getDate()), 'yesterday')],
        [/\btoday\b/, () => range(day(y, m, now.getDate()), day(y, m, now.getDate() + 1), 'today')],
        [/\b((?:19|20)\d{2})\b/, ([, year]) => range(day(Number(year), 0, 1), day(Number(year) + 1, 0, 1), year)]
    ];
    for (const [pattern, build] of rules) {
        const match = text.match(pattern);
        if (!match) continue;
        const found = build(match);
        if (found.from > now) return { rest: text, future: true };
        const rest = (text.slice(0, match.index) + ' ' + text.slice(match.index + match[0].length)).replace(/\b(?:from|in|during|over|at|on|of|taken)\s*$/, '').replace(/\s+/g, ' ').trim();
        return { ...found, rest };
    }
    return { rest: text };
}

const FILLER = /^(?:(?:of |from |with )?(?:us|the family|our family|the kids|everyone|everybody|family|all of us|the|some|our|my))?$/;
/**
 * Parse an addressed photo request from a real speech transcript, or null. Shapes:
 * "Nodie, show (me|us) (some|our) photos/pictures (of|from) …", "Nodie, photos of …",
 * "Nodie, stop/close the photos/slideshow". addressed: push-to-talk, so her name is optional.
 * peopleNames: the enabled people, matched as whole words and taken out of the smart-search query.
 */
function parsePhotoCommand(text, { addressed = false, peopleNames = [], now = new Date() } = {}) {
    if (typeof text !== 'string' || text.length > 300 || /["“”]/.test(text)) return null;
    const address = text.trim().match(NodieNames.ADDRESS);
    if (!address && !addressed) return null;
    let r = (address ? address[1] : text.trim()).toLowerCase().replace(/[.!?]+$/g, '').replace(/[,;:]/g, ' ').replace(/\s+/g, ' ').trim();
    if (/\b(?:if|when|unless|whether|said|says|say|means?|meaning|explain|imagine|how many|why|later|tomorrow|tonight)\b/.test(r)) return null;
    r = r.replace(/^(?:(?:can|could|would|will) you(?: please)?|please|i want to|i'd like to|let's|lets)\s+/, '').replace(/(?:\s+(?:please|for me|now|thanks|thank you|on the (?:tv|telly|big screen)))+$/, '');
    if (/^(?:don'?t|do not|never|not)\b/.test(r)) return null;
    if (new RegExp(`^(?:stop|close|end|exit|finish|hide|turn off|put away)(?: the| showing(?: the)?)? (?:photos?|pictures?|slide ?show)$`).test(r)) return { action: 'stop' };
    const ask = r.match(new RegExp(`^(?:(?:show|display|bring up|put up|put on|pull up|open|play|start|find)(?: me| us)?|(?:can|could) (?:i|we) see|(?:i|we) want to see|let me see|let us see)?\\s*(?:a |the |some |our |my |all (?:the |our )?|any |a few )?(?:family |old |recent |holiday )?${PHOTO_WORDS}\\b\\s*(.*)$`));
    if (!ask) return null;
    // A bare "photos ..." needs the verb unless it opens the request.
    let rest = ask[1].replace(/^(?:slide ?show )?(?:of|from|at|in|with|taken (?:at|in|on|during)|taken|showing|for)\b\s*/, '').trim();
    if (/\b(?:next|upcoming|coming)\b/.test(rest)) return { action: 'show', future: true };
    const dates = parseDates(rest, now);
    if (dates.future) return { action: 'show', future: true };
    rest = dates.rest.replace(/^(?:of|from|at|in|with)\b\s*/, '').replace(/\s+(?:of|from|at|in|with|and)$/, '').trim();
    const people = [];
    for (const name of peopleNames) {
        const pattern = new RegExp(`\\b${fold(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:'s)?\\b`);
        if (pattern.test(rest)) { people.push(name); rest = rest.replace(pattern, ' ').replace(/\s+/g, ' ').trim(); }
    }
    rest = rest.replace(/^(?:and|with|of|from)\s+/, '').replace(/\s+(?:and|with)$/, '').replace(/^(?:me and|and me)$/, '').trim();
    const query = FILLER.test(rest) ? undefined : clean(rest, 100);
    return { action: 'show', ...(query ? { query } : {}), ...(people.length ? { people } : {}), ...(dates.from ? { from: dates.from, to: dates.to, label: dates.label } : {}) };
}

/** What she says about a result. Never contains Immich text: only counts and the user's own words. */
const LINES = {
    'not-configured': "Photos aren't set up on this TV yet.",
    'invalid-config': "The photo library settings aren't valid, so I can't show photos.",
    'not-private': "The photo library settings file isn't private, so I won't use it.",
    'remote-host': "The photo library isn't on the home network, so I won't fetch photos from it.",
    'key-too-broad': 'The photo library key can do more than look, so I won\'t use it. It needs a read-only key.',
    auth: 'The photo library turned down my key, so I can\'t show photos right now.',
    forbidden: "The photo library key isn't allowed to look at photos.",
    'no-albums': 'No family albums are switched on for the TV yet.',
    'person-not-enabled': 'I can only look for people who are switched on for photos on the TV.',
    'person-unknown': "I don't know that person in the family albums.",
    'smart-off': 'I can only find photos by date or by person on this TV.',
    'smart-unavailable': "Photo search by description isn't switched on in the library, so try a date, like last Christmas.",
    'filter-unsupported': 'The photo library needs updating before I can show family albums safely.',
    future: "That hasn't happened yet, so there are no photos of it.",
    away: 'Open me on the TV first, then ask again.',
    none: "I couldn't find any photos like that in the family albums.",
    failed: "I couldn't reach the photo library just now."
};
function shownLine(count, command) {
    const about = command.query ? ` of ${command.query}` : command.people?.length ? ` of ${command.people.join(' and ')}` : '';
    const when = command.label ? ` from ${command.label}` : '';
    return `Here ${count === 1 ? 'is 1 photo' : `are ${count} photos`}${about}${when}.`;
}

/**
 * The main-process photo service: parses a transcript, searches, and keeps the current slideshow's
 * asset ids in memory only. show(session) / stop() are told to her window by the caller.
 */
class PhotoLibrary {
    constructor({ immich, config, logger, now = () => new Date(), onShow = () => {}, onStop = () => {}, away = () => false } = {}) {
        this.settings = typeof config === 'function' ? config : () => config;
        Object.assign(this, { immich, logger, now, onShow, onStop, away });
        this.session = null;
    }
    configured() { try { return Boolean(this.settings()); } catch { return true; } }
    async voiceCommand(text, { addressed = false } = {}) {
        let cfg;
        try { cfg = this.settings(); } catch (error) { cfg = { error }; }
        if (!cfg) return { handled: false };
        const command = parsePhotoCommand(text, { addressed, peopleNames: cfg.people || [], now: this.now() });
        if (!command) return { handled: false };
        const report = (status, code) => this.logger?.write('info', 'photos.voice', { status, ...(code ? { code } : {}) });
        if (command.action === 'stop') {
            const had = Boolean(this.session);
            this.stop();
            report('stopped');
            return { handled: true, status: 'done', say: had ? 'Okay.' : "There aren't any photos showing." };
        }
        if (cfg.error) { report('error', cfg.error.code || 'invalid-config'); return { handled: true, status: 'error', say: LINES[cfg.error.code] || LINES['invalid-config'] }; }
        if (command.future) { report('none', 'future'); return { handled: true, status: 'none', say: LINES.future }; }
        if (this.away()) { report('error', 'away'); return { handled: true, status: 'error', say: LINES.away }; }
        let found;
        try { found = await this.immich.search(command); }
        catch (error) {
            const code = error instanceof ImmichError ? error.code : 'failed';
            report('error', code);
            return { handled: true, status: 'error', say: LINES[code] || LINES.failed };
        }
        if (!found.photos.length) { report('none'); return { handled: true, status: 'none', say: LINES.none }; }
        this.stop();
        const id = require('node:crypto').randomUUID();
        this.session = { id, photos: found.photos, albumIds: found.albumIds };
        report('shown', String(found.photos.length));
        this.onShow({ session: id, count: found.photos.length, slideSeconds: cfg.slideSeconds });
        return { handled: true, status: 'done', say: shownLine(found.photos.length, command) };
    }
    /** One slide by position in the current slideshow: { bytes, type, caption } or { skip: true }. */
    async slide(session, index) {
        const current = this.session;
        if (!current || session !== current.id || !Number.isInteger(index) || index < 0 || index >= current.photos.length) return { stopped: true };
        const photo = current.photos[index];
        try {
            const { bytes, type } = await this.immich.image(photo.id, current.albumIds);
            if (this.session !== current) return { stopped: true };
            return { bytes, type, caption: photo.caption };
        } catch (error) {
            this.logger?.write('info', 'photos.slide', { status: 'skipped', code: error instanceof ImmichError ? error.code : 'failed' });
            return { skip: true };
        }
    }
    /** End the slideshow and forget its ids (presence away, Back, "stop the photos"). */
    stop() {
        if (!this.session) return false;
        this.session = null;
        this.onStop();
        return true;
    }
}

/**
 * Settings → Connections registry entry (registered in lib/connections.js CONNECTION_TYPES). probe(ctx, signal)
 * uses ctx.immich (main's Immich instance) and returns a fixed state and detail code only, never addresses or names.
 */
const PROBE_STATES = { ok: ['connected'], 'not-configured': ['not-set-up'], 'not-private': ['needs-fixing', 'not-private'], 'invalid-config': ['needs-fixing', 'invalid'], 'remote-host': ['needs-fixing', 'bad-address'], 'key-too-broad': ['needs-fixing', 'not-read-only'], auth: ['needs-fixing', 'refused'], forbidden: ['needs-fixing', 'refused'], 'no-albums': ['needs-fixing', 'invalid'], cancelled: ['unreachable', 'timeout'] };
const immichConnection = Object.freeze({
    id: 'immich',
    name: 'Immich photos',
    description: 'Shows family photos on the TV when you ask. Read only, and only the albums and people you choose.',
    doc: 'docs/IMMICH.adoc',
    // albums and people are lists in the private setup file; shown as text until the kit adds a list field.
    fields: Object.freeze([{ key: 'url', kind: 'address' }, { key: 'apiKey', kind: 'secret' }, { key: 'albums', kind: 'text' }, { key: 'people', kind: 'text' }]),
    probe: async (ctx, signal) => {
        if (!ctx?.immich) return { state: 'not-set-up', place: 'here' };
        const { code = 'ok' } = await ctx.immich.probe(signal);
        const [state, detail] = PROBE_STATES[code] || ['unreachable'];
        return { state, ...(detail ? { detail } : {}), place: 'here' };
    },
    timeoutState: 'unreachable'
});

module.exports = { DEFAULT_CONFIG_PATH, READ_ONLY_PERMISSIONS, MAX_PHOTOS, MAX_IMAGE, ImmichError, Immich, PhotoLibrary, validConfig, loadConfig, showable, caption, sniffImage, readCapped, parseDates, parsePhotoCommand, shownLine, LINES, immichConnection };
