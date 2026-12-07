/**
 * Read-only Immich photo library for the TV slideshow ("Nodie, show photos from last Christmas").
 * Runs only in the Electron main process: the API key never reaches the renderer, the Unmute
 * container, the model or the logs, and images are passed to her window as bytes, never cached to disk.
 * Built on the integration kit (unmute-service/kit, docs/INTEGRATIONS.adoc): every request goes
 * through safeJson / safeBinary (host policy, pinned DNS, no redirects, one deadline, streamed cap).
 *
 * Shared-TV privacy, all fail-closed:
 *  - Only albums the owner lists ("Family albums") are searched; every asset is checked to be in one
 *    of them before it is shown, so a server that ignores the album filter shows nothing.
 *  - Archived, locked, hidden, trashed and offline assets are never shown, and only still images.
 *  - Face-name searches only for people the owner enabled; a known but not-enabled person is refused.
 *  - Local network only unless the owner sets NODIE_ALLOW_REMOTE_CONNECTIONS=1 (kit policy).
 *  - The API key must be shown to be read-only: Immich must report its permissions
 *    (GET /api/api-keys/me) and every one must be a read or view permission. A key that cannot be
 *    checked is refused (key-unverified) unless the owner sets allowUnverifiedKey for an old Immich.
 * Captions are cleaned, display-only text, never spoken or sent to the model. Logs are codes only.
 */
const os = require('node:os');
const path = require('node:path');
const kit = require('../unmute-service/kit/index.cjs');
const NodieNames = require('../modules/name-variants');

const DEFAULT_CONFIG_PATH = path.join(os.homedir(), '.config/nodie/immich.json');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Permissions a key may carry. Anything else (including "all") means the key could change or export the library.
const READ_ONLY_PERMISSIONS = new Set(['asset.read', 'asset.view', 'album.read', 'person.read', 'apiKey.read', 'server.about', 'timeline.read', 'tag.read', 'memory.read']);
const MAX_ALBUMS = 10, MAX_PEOPLE = 20, MAX_PHOTOS = 60, PER_ALBUM = 40;
const MAX_JSON = 4_000_000, MAX_IMAGE = 8_000_000;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
/** The private setup file and a saved Settings connection share this schema (kit field vocabulary). */
const FIELDS = Object.freeze({
    url: { kind: 'address', required: true },
    apiKey: { kind: 'secret', required: true, pattern: /^[A-Za-z0-9_\-]{20,128}$/ },
    albums: { kind: 'list', max: MAX_ALBUMS, pattern: /^[^\u0000-\u001f]{1,80}$/, default: [] },
    people: { kind: 'list', max: MAX_PEOPLE, pattern: /^[^\u0000-\u001f]{1,80}$/, default: [] },
    smartSearch: { kind: 'boolean', default: true },
    slideSeconds: { kind: 'integer', min: 4, max: 60, default: 8 },
    allowUnverifiedKey: { kind: 'boolean', default: false }
});

class ImmichError extends Error { constructor(code) { super(code); this.code = code; } }

const clean = (value, max) => kit.cleanOptional(value, max);
const fold = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

/** Validate a config object (setup file or Settings); throws ImmichError('invalid-config'), never echoing a value. */
function validConfig(raw) {
    const result = kit.validateFields(FIELDS, raw);
    if (!result.ok) throw new ImmichError('invalid-config');
    const names = list => [...new Set(list.map(item => clean(item, 80)).filter(Boolean))];
    const v = result.value;
    return Object.freeze({ ...v, url: v.url.replace(/\/+$/, '').replace(/\/api$/, ''), albums: names(v.albums), people: names(v.people) });
}

/** The private setup file through the kit: { state: 'ok', config } or { state: 'missing' | 'not-private' | 'invalid' }. */
function loadConfig(file = DEFAULT_CONFIG_PATH) {
    return kit.loadConfig({ file, schema: validConfig });
}

/** Fail-closed: an asset is shown only when Immich says plainly it is an ordinary, visible, live still image. */
function showable(asset) {
    if (!asset || typeof asset !== 'object' || typeof asset.id !== 'string' || !UUID.test(asset.id)) return false;
    if (asset.type !== 'IMAGE' || asset.isTrashed !== false || asset.isOffline === true) return false;
    if (typeof asset.visibility === 'string') return asset.visibility === 'timeline' && asset.isArchived !== true;
    // Servers before the visibility field: only an explicit isArchived false counts.
    return asset.isArchived === false;
}

/** Display-only caption: the date taken and the place, from validated, cleaned fields. */
function caption(asset) {
    const when = Date.parse(asset.localDateTime || asset.exifInfo?.dateTimeOriginal || asset.fileCreatedAt || '');
    const date = Number.isFinite(when) ? new Date(when).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : undefined;
    const exif = asset.exifInfo && typeof asset.exifInfo === 'object' ? asset.exifInfo : {};
    const place = [clean(exif.city, 40), clean(exif.state, 40), clean(exif.country, 40)].filter(Boolean).slice(0, 2).join(', ') || undefined;
    return [date, place].filter(Boolean).join(' · ') || '';
}
const takenAt = asset => { const t = Date.parse(asset.localDateTime || asset.fileCreatedAt || ''); return Number.isFinite(t) ? t : 0; };

/** Kit error codes to this integration's codes (what she says and what Settings shows). */
const KIT_CODES = { 'http-401': 'auth', 'http-403': 'forbidden', 'http-404': 'not-found', 'http-400': 'rejected', 'remote-host': 'remote-host', 'private-host': 'remote-host', 'insecure-remote': 'remote-host', 'too-large': 'oversized', 'invalid-response': 'invalid-response', 'unexpected-type': 'invalid-response', aborted: 'cancelled' };
const fromKit = error => new ImmichError(error instanceof ImmichError ? error.code : KIT_CODES[error?.code] || 'unreachable');

class Immich {
    /**
     * config(): { state, config } (loadConfig, or a saved Settings connection); allowRemote(): the
     * owner's NODIE_ALLOW_REMOTE_CONNECTIONS switch. fetchImpl / lookup: unit-test fakes only (kit.transportFor).
     */
    constructor({ config, allowRemote = () => false, fetchImpl, lookup, timeoutMs = 5000, imageTimeoutMs = 10000 } = {}) {
        this.settings = typeof config === 'function' ? config : () => config;
        Object.assign(this, { allowRemote, timeoutMs, imageTimeoutMs, transport: kit.transportFor({ fetchImpl, lookup }) });
        this.verified = null; // the key whose permissions were last checked
    }
    /** The usable config, or an ImmichError: not-configured, not-private, invalid-config. */
    config() {
        const loaded = this.settings();
        if (!loaded || loaded.state === 'missing') throw new ImmichError('not-configured');
        if (loaded.state === 'not-private') throw new ImmichError('not-private');
        if (loaded.state !== 'ok' || !loaded.config) throw new ImmichError('invalid-config');
        return loaded.config;
    }
    options(cfg, { signal, image = false } = {}) {
        return { headers: { 'x-api-key': cfg.apiKey }, signal, timeoutMs: image ? this.imageTimeoutMs : this.timeoutMs, maxBytes: image ? MAX_IMAGE : MAX_JSON, allowRemote: Boolean(this.allowRemote()), ...this.transport };
    }
    async json(cfg, pathname, { body, signal } = {}) {
        try {
            return await kit.safeJson(cfg.url + '/api' + pathname, { ...this.options(cfg, { signal }), ...(body ? { method: 'POST', body: JSON.stringify(body), headers: { 'x-api-key': cfg.apiKey, 'Content-Type': 'application/json' } } : {}) });
        } catch (error) { throw fromKit(error); }
    }
    /** The config, after the read-only key check (once per key). */
    async ready(signal) {
        const cfg = this.config();
        if (this.verified !== cfg.apiKey) {
            let key = null;
            try { key = await this.json(cfg, '/api-keys/me', { signal }); }
            catch (error) {
                // Fail closed: a key whose permissions Immich cannot report is not used, unless the owner
                // said so for an old Immich (allowUnverifiedKey). Auth and network failures stay as they are.
                if (!['not-found', 'forbidden', 'rejected', 'invalid-response'].includes(error.code)) throw error;
                if (!cfg.allowUnverifiedKey) throw new ImmichError('key-unverified');
            }
            if (key !== null) {
                const permissions = key?.permissions;
                if (!Array.isArray(permissions) || !permissions.length || permissions.some(p => typeof p !== 'string' || !READ_ONLY_PERMISSIONS.has(p))) throw new ImmichError('key-too-broad');
            }
            this.verified = cfg.apiKey;
        }
        return cfg;
    }
    /** Whitelisted albums that exist, as ids. Names match case-insensitively; ids match exactly. */
    async albums(cfg, signal) {
        if (!cfg.albums.length) throw new ImmichError('no-albums');
        const list = await this.json(cfg, '/albums', { signal });
        if (!Array.isArray(list)) throw new ImmichError('invalid-response');
        const wanted = new Set(cfg.albums.map(fold));
        const ids = list.filter(a => a && typeof a.id === 'string' && UUID.test(a.id) && (wanted.has(fold(a.id)) || (typeof a.albumName === 'string' && wanted.has(fold(a.albumName))))).map(a => a.id.toLowerCase());
        if (!ids.length) throw new ImmichError('no-albums');
        return [...new Set(ids)].slice(0, MAX_ALBUMS);
    }
    /** Immich people (not hidden) as {id, name}; [] when the key may not read people. */
    async people(cfg, signal) {
        let data;
        try { data = await this.json(cfg, '/people?withHidden=false&size=500', { signal }); }
        catch (error) { if (['forbidden', 'not-found'].includes(error.code)) return []; throw error; }
        const list = Array.isArray(data?.people) ? data.people : [];
        return list.filter(p => p && typeof p.id === 'string' && UUID.test(p.id) && p.isHidden !== true && clean(p.name, 80)).map(p => ({ id: p.id.toLowerCase(), name: clean(p.name, 80) }));
    }
    /**
     * Find showable photos for a parsed request {query?, from?, to?, people?: [spoken names]}.
     * Resolves { photos: [{id, caption}], albumIds } or throws an ImmichError code.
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
            try { data = await this.json(cfg, plan.query ? '/search/smart' : '/search/metadata', { body, signal }); }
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
        const list = await this.json(cfg, `/albums?assetId=${encodeURIComponent(id)}`, { signal });
        return Array.isArray(list) && list.some(a => typeof a?.id === 'string' && albumIds.includes(a.id.toLowerCase()));
    }
    /** One slide's preview image, re-checked (still visible, still in an allowed album) just before it is fetched. */
    async image(id, albumIds, { signal } = {}) {
        if (typeof id !== 'string' || !UUID.test(id)) throw new ImmichError('invalid');
        const cfg = await this.ready(signal);
        const [asset, member] = await Promise.all([this.json(cfg, `/assets/${id}`, { signal }), this.inAlbums(cfg, id, albumIds, signal)]);
        if (!showable(asset) || asset.id.toLowerCase() !== id || !member) throw new ImmichError('not-showable');
        // The kit checks the declared type and the file's own first bytes (JPEG, PNG or WebP).
        try { return await kit.safeBinary(`${cfg.url}/api/assets/${id}/thumbnail?size=preview`, { ...this.options(cfg, { signal, image: true }), types: IMAGE_TYPES }); }
        catch (error) { throw fromKit(error); }
    }
    /** Settings → Connections ('live' probe): fixed codes only. */
    async probe(signal) {
        try { const cfg = await this.ready(signal); await this.albums(cfg, signal); return { state: 'connected', place: 'here' }; }
        catch (error) {
            const [state, detail] = PROBE_STATES[error instanceof ImmichError ? error.code : 'failed'] || ['unreachable'];
            return { state, ...(detail ? { detail } : {}), place: 'here' };
        }
    }
}
const PROBE_STATES = { 'not-configured': ['not-set-up'], 'not-private': ['needs-fixing', 'not-private'], 'invalid-config': ['needs-fixing', 'invalid'], 'remote-host': ['needs-fixing', 'bad-address'], 'key-too-broad': ['needs-fixing', 'not-read-only'], 'key-unverified': ['needs-fixing', 'not-read-only'], auth: ['needs-fixing', 'refused'], forbidden: ['needs-fixing', 'refused'], 'no-albums': ['needs-fixing', 'invalid'], cancelled: ['unreachable', 'timeout'] };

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
    'key-unverified': "I can't confirm the photo library key is read-only, so I won't use it.",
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
const CODES = [...Object.keys(LINES), 'unreachable', 'oversized', 'invalid-response', 'not-found', 'rejected', 'cancelled', 'not-showable', 'invalid'];
function shownLine(count, command) {
    const about = command.query ? ` of ${command.query}` : command.people?.length ? ` of ${command.people.join(' and ')}` : '';
    const when = command.label ? ` from ${command.label}` : '';
    return `Here ${count === 1 ? 'is 1 photo' : `are ${count} photos`}${about}${when}.`;
}

/**
 * The main-process photo service: parses a transcript, searches, and keeps the current slideshow's
 * asset ids in memory only. onShow / onStop tell her window. logger: the Electron logger; it is
 * wrapped in the kit's codes-only logger (photos.voice, photos.slide).
 */
class PhotoLibrary {
    constructor({ immich, logger, now = () => new Date(), onShow = () => {}, onStop = () => {}, away = () => false } = {}) {
        Object.assign(this, { immich, now, onShow, onStop, away });
        this.log = kit.createLogger({ write: (...args) => logger?.write(...args), scope: 'photos', codes: { code: CODES, status: ['stopped', 'error', 'none', 'shown', 'skipped'] } });
        this.session = null;
    }
    /** Is there a setup at all (valid or not)? Without one, photo requests go to the model. */
    configured() { const loaded = this.immich.settings(); return Boolean(loaded) && loaded.state !== 'missing'; }
    async voiceCommand(text, { addressed = false } = {}) {
        if (!this.configured()) return { handled: false };
        let cfg = null, problem = null;
        try { cfg = this.immich.config(); } catch (error) { problem = error.code; }
        const command = parsePhotoCommand(text, { addressed, peopleNames: cfg?.people || [], now: this.now() });
        if (!command) return { handled: false };
        const report = (status, code) => this.log('voice', { status, ...(code ? { code } : {}) });
        if (command.action === 'stop') {
            const had = Boolean(this.session);
            this.stop();
            report('stopped');
            return { handled: true, status: 'done', say: had ? 'Okay.' : "There aren't any photos showing." };
        }
        if (problem) { report('error', problem); return { handled: true, status: 'error', say: LINES[problem] || LINES['invalid-config'] }; }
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
        this.log('voice', { status: 'shown', count: found.photos.length });
        this.onShow({ session: id, count: found.photos.length, slideSeconds: cfg.slideSeconds });
        return { handled: true, status: 'done', say: shownLine(found.photos.length, command) };
    }
    /** One slide by position in the current slideshow: { bytes, type, caption }, { skip: true } or { stopped: true }. */
    async slide(session, index) {
        const current = this.session;
        if (!current || session !== current.id || !Number.isInteger(index) || index < 0 || index >= current.photos.length) return { stopped: true };
        const photo = current.photos[index];
        try {
            const { bytes, type } = await this.immich.image(photo.id, current.albumIds);
            if (this.session !== current) return { stopped: true };
            return { bytes: new Uint8Array(bytes), type, caption: photo.caption };
        } catch (error) {
            this.log('slide', { status: 'skipped', code: error instanceof ImmichError ? error.code : 'failed' });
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

module.exports = { DEFAULT_CONFIG_PATH, FIELDS, READ_ONLY_PERMISSIONS, MAX_PHOTOS, MAX_IMAGE, ImmichError, Immich, PhotoLibrary, validConfig, loadConfig, showable, caption, parseDates, parsePhotoCommand, shownLine, LINES };
