/**
 * Google sign-in for Nodie (main process only), with OAuth 2.0 for TVs and limited-input devices
 * (the "device flow"): Nodie shows a short code, someone types it at google.com/device on their
 * phone or computer, and Nodie polls Google until they have said yes or no.
 * https://developers.google.com/identity/protocols/oauth2/limited-input-device
 *
 * What it asks for: YouTube read-only, nothing else (SCOPES). More scopes (e.g. Calendar
 * read-only) can be added to SCOPES later; an existing sign-in would then need signing in again.
 *
 * Secrets:
 *   - The client id and secret come from GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET
 *     (.env or the environment; docs/GOOGLE.adoc). Never stored or sent anywhere but Google.
 *   - The refresh token is encrypted with Electron's safeStorage (the OS keyring) and kept in
 *     electron-store, like the memory password (lib/memory-settings.js).
 *   - The access token lives in memory only.
 *   - None of them is ever returned to a renderer (status() is the only shape Settings sees) or
 *     logged: logs carry short codes only.
 *
 * Every request: redirect:'error', a timeout, a response size cap, strict JSON validation.
 */
const KEY = 'googleAccount';
const YOUTUBE_READONLY = 'https://www.googleapis.com/auth/youtube.readonly';
const SCOPES = Object.freeze([YOUTUBE_READONLY]);
const ENDPOINTS = Object.freeze({
    deviceCode: 'https://oauth2.googleapis.com/device/code',
    token: 'https://oauth2.googleapis.com/token',
    revoke: 'https://oauth2.googleapis.com/revoke',
    channels: 'https://www.googleapis.com/youtube/v3/channels',
    subscriptions: 'https://www.googleapis.com/youtube/v3/subscriptions'
});
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const MAX_CHANNELS = 500, PAGE_SIZE = 50, MAX_PAGES = Math.ceil(MAX_CHANNELS / PAGE_SIZE) + 1;
const TIMEOUT_MS = 10000, SMALL_BODY = 64 * 1024, PAGE_BODY = 512 * 1024;
// RFC 8628 §3.5: on slow_down, add 5 seconds to the polling interval for this and later requests.
const SLOW_DOWN_STEP = 5, MAX_INTERVAL = 60;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;

// Plain words for the family; `code` is what is logged.
const MESSAGES = {
    unconfigured: "Google sign-in isn't set up on this computer yet. Whoever looks after Nodie can follow the Google guide in her documentation.",
    keyring: "This computer has no keyring Nodie can use, so she can't stay signed in to Google.",
    unreachable: "Nodie couldn't reach Google. Check the internet connection and try again.",
    'bad-response': 'Google sent an answer Nodie didn’t understand. Try again later.',
    denied: 'Sign-in was cancelled. Choose Sign in to try again.',
    expired: 'The code ran out of time. Choose Sign in to get a new one.',
    client: "Google didn't accept Nodie's sign-in setup. Whoever looks after Nodie should check the Google guide.",
    policy: "This Google account isn't allowed to sign in to Nodie. Try a different account.",
    scope: "Google didn't give Nodie access to YouTube. Choose Sign in and allow it.",
    revoked: 'Nodie no longer has access to this Google account. Sign in again to carry on.',
    'signed-out': 'Sign in to Google first.',
    busy: 'Nodie is already fetching your subscriptions.',
    refused: "YouTube didn't let Nodie read your subscriptions just now. Try again later.",
    'api-disabled': "The YouTube Data API isn't turned on in Nodie's Google Cloud project. Whoever looks after Nodie should check the Google guide.",
    failed: 'Something went wrong talking to Google. Try again.'
};
class GoogleError extends Error {
    constructor(code) { super(MESSAGES[code] || MESSAGES.failed); this.code = MESSAGES[code] ? code : 'failed'; }
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const boundedString = (value, max, pattern) => typeof value === 'string' && value.length > 0 && value.length <= max && (!pattern || pattern.test(value));
const boundedInt = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
/**
 * Channel names from Google, cleaned exactly as the announcer cleans titles it speaks
 * (cleanTitle in lib/media-announcements.js, feat/youtube-announcements #147): NFKC; tags,
 * markup characters, control, private-use and format (bidi, zero-width) characters removed;
 * single-spaced; at most 80 characters, cut at a word. Stored names are spoken as they are, so
 * they are cleaned before they are stored. Once #147 is on master, import it from there instead
 * (tests/unit/google-account.test.js checks the two agree whenever that file exists).
 */
const TITLE_MAX = 80;
function cleanTitle(value) {
    if (typeof value !== 'string') return '';
    let text = value.normalize('NFKC')
        .replace(/<[^>]*>/g, ' ')                       // HTML-ish tags
        .replace(/\p{Cf}/gu, '')                          // format (incl. bidi, zero-width): removed, so "Show\u2066X" is "ShowX"
        .replace(/[\p{Cc}\p{Co}\p{Cs}]/gu, ' ')           // control (incl. newlines), private use
        .replace(/[<>`*_#|\\{}[\]~^$]/g, ' ')            // markup characters
        .replace(/\s+/g, ' ').trim();
    if ([...text].length > TITLE_MAX) {
        const cut = [...text].slice(0, TITLE_MAX).join('');
        const space = cut.lastIndexOf(' ');
        text = (space > TITLE_MAX / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—(]+$/u, '');
    }
    return text;
}

/**
 * One JSON request. Returns { status, json } (json is null for an empty body). Throws
 * GoogleError('unreachable') when Google can't be reached, times out or redirects, and
 * GoogleError('bad-response') when the body is too big or isn't JSON.
 */
async function requestJson(fetchImpl, url, { method = 'GET', form = null, bearer = null, timeoutMs = TIMEOUT_MS, maxBytes = SMALL_BODY } = {}) {
    const headers = { Accept: 'application/json' };
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    const init = { method, headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) };
    if (form) { init.body = new URLSearchParams(form).toString(); headers['Content-Type'] = 'application/x-www-form-urlencoded'; }
    let response;
    try { response = await fetchImpl(url, init); } catch { throw new GoogleError('unreachable'); }
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) { response.body?.cancel().catch(() => {}); throw new GoogleError('bad-response'); }
    let text = '';
    try {
        if (response.body?.getReader) {
            const reader = response.body.getReader(), chunks = [];
            let size = 0;
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > maxBytes) { reader.cancel().catch(() => {}); throw new GoogleError('bad-response'); }
                chunks.push(value);
            }
            text = Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8');
        } else {
            text = await response.text();
            if (Buffer.byteLength(text) > maxBytes) throw new GoogleError('bad-response');
        }
    } catch (error) { throw error instanceof GoogleError ? error : new GoogleError('unreachable'); }
    if (!text.trim()) return { status: response.status, json: null };
    try { return { status: response.status, json: JSON.parse(text) }; } catch { throw new GoogleError('bad-response'); }
}

/** The code Google gave in an OAuth error body, if it is one of the short known ones. */
const oauthError = json => (isPlainObject(json) && typeof json.error === 'string' && /^[a-z_]{1,64}$/.test(json.error) ? json.error : null);

/** The device code response, or throws. Only https://(www.)google.com/... is accepted as the place to go. */
function validateDeviceCode(json) {
    if (!isPlainObject(json)) throw new GoogleError('bad-response');
    const { device_code: deviceCode, user_code: userCode, expires_in: expiresIn } = json;
    const verification = json.verification_url ?? json.verification_uri;
    const interval = json.interval ?? 5;
    if (!boundedString(deviceCode, 512, /^[\x21-\x7e]+$/) || !boundedString(userCode, 32, /^[A-Za-z0-9-]+$/) || !boundedInt(expiresIn, 30, 3600) || !boundedInt(interval, 1, MAX_INTERVAL) || !boundedString(verification, 200)) throw new GoogleError('bad-response');
    let url;
    try { url = new URL(verification); } catch { throw new GoogleError('bad-response'); }
    if (url.protocol !== 'https:' || !['google.com', 'www.google.com'].includes(url.hostname) || url.username || url.password || url.port || url.search || url.hash) throw new GoogleError('bad-response');
    // Shown on the TV as typed: "google.com/device".
    return { deviceCode, userCode, expiresIn, interval, url: url.href, shownUrl: `${url.hostname.replace(/^www\./, '')}${url.pathname.replace(/\/$/, '')}` };
}

/** A token response (sign-in or refresh), or throws. A sign-in must carry a refresh token. */
function validateTokens(json, { needRefresh }) {
    if (!isPlainObject(json)) throw new GoogleError('bad-response');
    const { access_token: accessToken, expires_in: expiresIn, refresh_token: refreshToken, scope, token_type: tokenType } = json;
    if (!boundedString(accessToken, 4096, /^[\x21-\x7e]+$/) || !boundedInt(expiresIn, 1, 86400)) throw new GoogleError('bad-response');
    if (tokenType !== undefined && (typeof tokenType !== 'string' || tokenType.toLowerCase() !== 'bearer')) throw new GoogleError('bad-response');
    if (refreshToken !== undefined && !boundedString(refreshToken, 2048, /^[\x21-\x7e]+$/)) throw new GoogleError('bad-response');
    if (needRefresh && refreshToken === undefined) throw new GoogleError('bad-response');
    if (scope !== undefined && typeof scope !== 'string') throw new GoogleError('bad-response');
    // Google may grant fewer scopes than asked for (the person unticked them): YouTube must be there.
    if (typeof scope === 'string' && !scope.split(/\s+/).includes(YOUTUBE_READONLY)) throw new GoogleError('scope');
    return { accessToken, expiresIn, refreshToken: refreshToken ?? null };
}

/** A 403 because the YouTube Data API isn't enabled in the Cloud project (the likeliest setup slip). */
function apiDisabled(json) {
    const error = isPlainObject(json) && isPlainObject(json.error) ? json.error : null;
    if (!error) return false;
    const reasons = [...(Array.isArray(error.errors) ? error.errors : []), ...(Array.isArray(error.details) ? error.details : [])].map(item => isPlainObject(item) ? item.reason : null);
    return reasons.includes('accessNotConfigured') || reasons.includes('SERVICE_DISABLED');
}

/** One page of subscriptions.list: [{ id, title }] and the next page token, or throws. */
function validateSubscriptionsPage(json) {
    if (!isPlainObject(json) || !Array.isArray(json.items) || json.items.length > PAGE_SIZE) throw new GoogleError('bad-response');
    const next = json.nextPageToken;
    if (next !== undefined && !boundedString(next, 256, /^[A-Za-z0-9_-]+$/)) throw new GoogleError('bad-response');
    const channels = [];
    for (const item of json.items) {
        const snippet = isPlainObject(item) && isPlainObject(item.snippet) ? item.snippet : null;
        const resource = snippet && isPlainObject(snippet.resourceId) ? snippet.resourceId : null;
        // Anything that isn't a well-formed channel is skipped, not trusted.
        if (!resource || resource.kind !== 'youtube#channel' || !boundedString(resource.channelId, 24, CHANNEL_ID)) continue;
        channels.push({ id: resource.channelId, title: cleanTitle(snippet.title) || 'Unnamed channel' });
    }
    return { channels, next: next ?? null };
}

/** "Ben" from a channel title like "Ben Weeks": a first name only, never an email address. */
function firstName(title) {
    const word = cleanTitle(title).split(' ')[0] || '';
    return word && !word.includes('@') ? [...word].slice(0, 40).join('') : null;
}

class GoogleAccount {
    /**
     * @param store        electron-store (get/set/delete)
     * @param safeStorage  Electron safeStorage
     * @param clientId / clientSecret  () => string|null (read each time, so .env edits apply on restart)
     * @param fetch        fetch implementation (tests pass a fake Google)
     * @param wait         (ms, signal) => Promise: the polling delay (tests make it instant)
     * @param now          () => ms
     * @param log          (event, code) => void: codes only, never tokens or names
     * @param onChange     (status) => void: pushed to Settings while signing in
     */
    constructor({ store, safeStorage, clientId = () => null, clientSecret = () => null, fetch: fetchImpl = globalThis.fetch, wait = defaultWait, now = () => Date.now(), log = () => {}, onChange = () => {} }) {
        Object.assign(this, { store, safeStorage, clientId, clientSecret, fetchImpl, wait, now, log, onChange });
        this.pending = null;   // { userCode, shownUrl, expiresAt, controller }
        this.access = null;    // { token, expiresAt }: memory only
        this.refreshing = null;
        // Bumped whenever the account is forgotten or replaced: a reply that arrives for an older
        // account (a refresh that was in flight during Sign out) is dropped.
        this.epoch = 0;
        this.starting = null;  // the one sign-in start in flight
        this.fetching = false;
        this.message = null;   // the last outcome worth showing ({ code, text })
    }

    configured() { return Boolean(this.clientId() && this.clientSecret()); }
    secure() { return this.safeStorage.isEncryptionAvailable() && this.safeStorage.getSelectedStorageBackend?.() !== 'basic_text'; }
    saved() { const value = this.store.get(KEY); return isPlainObject(value) && typeof value.encryptedRefreshToken === 'string' ? value : null; }

    /** All Settings ever sees: no token, device code, client id or email. */
    status() {
        const saved = this.saved();
        const state = !this.configured() ? 'unconfigured' : this.pending ? 'waiting' : saved ? 'signed-in' : 'signed-out';
        const result = { state, secureStorage: this.secure(), name: saved && typeof saved.name === 'string' ? saved.name : null, message: this.message?.text || null, messageCode: this.message?.code || null };
        if (this.pending) Object.assign(result, { code: this.pending.userCode, url: this.pending.shownUrl, expiresAt: this.pending.expiresAt });
        return result;
    }

    note(code, event = 'google.signin') { this.message = code ? { code, text: MESSAGES[code] || MESSAGES.failed } : null; if (code) this.log(event, code); }
    changed() { try { this.onChange(this.status()); } catch { /* a closed window */ } }
    credentials() {
        const clientId = this.clientId(), clientSecret = this.clientSecret();
        if (!clientId || !clientSecret) throw new GoogleError('unconfigured');
        return { client_id: clientId, client_secret: clientSecret };
    }

    /**
     * Asks Google for a code to show, then polls in the background. Returns the status to show.
     * One start at a time: a second Sign in while the first is still asking gets the same answer.
     */
    startSignIn() {
        if (!this.starting) this.starting = this.beginSignIn().finally(() => { this.starting = null; });
        return this.starting;
    }

    async beginSignIn() {
        const credentials = this.credentials();
        if (!this.secure()) { this.note('keyring'); throw new GoogleError('keyring'); }
        this.cancelSignIn({ quiet: true });
        this.note(null);
        const { status, json } = await requestJson(this.fetchImpl, ENDPOINTS.deviceCode, { method: 'POST', form: { client_id: credentials.client_id, scope: SCOPES.join(' ') } });
        if (status !== 200) {
            const error = oauthError(json);
            const code = error === 'invalid_client' || error === 'unauthorized_client' ? 'client' : error === 'invalid_scope' ? 'scope' : error === 'admin_policy_enforced' || error === 'org_internal' ? 'policy' : 'failed';
            this.note(code); throw new GoogleError(code);
        }
        const device = validateDeviceCode(json);
        const controller = new AbortController();
        // Any flow still running is stopped before this one takes over.
        this.cancelSignIn({ quiet: true });
        const flow = this.pending = { userCode: device.userCode, shownUrl: device.shownUrl, expiresAt: this.now() + device.expiresIn * 1000, controller };
        this.log('google.signin', 'code-shown');
        // Runs until signed in, refused, expired or cancelled; it reports through onChange.
        this.polling = this.poll(device, flow).catch(() => {});
        this.changed();
        return this.status();
    }

    /** Stop waiting for the code (Settings' Cancel, or a new Sign in). */
    cancelSignIn({ quiet = false } = {}) {
        if (!this.pending) return this.status();
        this.pending.controller.abort();
        this.pending = null;
        if (!quiet) { this.log('google.signin', 'cancelled'); this.changed(); }
        return this.status();
    }

    async poll(device, flow) {
        const signal = flow.controller.signal;
        let interval = device.interval;
        const deadline = this.now() + device.expiresIn * 1000;
        // Only the current flow may end the sign-in: a flow that was replaced or cancelled is silent.
        const finish = code => { if (signal.aborted || this.pending !== flow) return; this.pending = null; this.note(code); this.changed(); };
        for (;;) {
            await this.wait(interval * 1000, signal);
            if (signal.aborted) return;
            if (this.now() >= deadline) return finish('expired');
            let reply;
            try {
                const credentials = this.credentials();
                reply = await requestJson(this.fetchImpl, ENDPOINTS.token, { method: 'POST', form: { ...credentials, device_code: device.deviceCode, grant_type: DEVICE_GRANT } });
            } catch (error) {
                // A dropped connection while waiting is not the end: try again at the next interval.
                if (error.code === 'unreachable') continue;
                return finish(error.code);
            }
            if (signal.aborted || this.pending !== flow) {
                // Cancelled while Google was saying yes: don't leave an unused grant at Google.
                if (reply.status === 200 && isPlainObject(reply.json) && typeof reply.json.refresh_token === 'string') void this.revoke(reply.json.refresh_token);
                return;
            }
            if (reply.status === 200) {
                let tokens;
                try { tokens = validateTokens(reply.json, { needRefresh: true }); } catch (error) { return finish(error.code); }
                return this.signedIn(tokens, flow);
            }
            const error = oauthError(reply.json);
            if (error === 'authorization_pending') continue;
            if (error === 'slow_down') { interval = Math.min(MAX_INTERVAL, interval + SLOW_DOWN_STEP); this.log('google.signin', 'slow-down'); continue; }
            if (error === 'access_denied') return finish('denied');
            if (error === 'expired_token' || error === 'invalid_grant') return finish('expired');
            if (error === 'invalid_client' || error === 'unauthorized_client') return finish('client');
            if (error === 'admin_policy_enforced' || error === 'org_internal') return finish('policy');
            if (error === 'rate_limit_exceeded' || reply.status === 429 || reply.status >= 500) { interval = Math.min(MAX_INTERVAL, interval + SLOW_DOWN_STEP); continue; }
            return finish('failed');
        }
    }

    async signedIn(tokens, flow) {
        if (flow.controller.signal.aborted || this.pending !== flow) { void this.revoke(tokens.refreshToken); return; }
        let encryptedRefreshToken;
        try { encryptedRefreshToken = this.safeStorage.encryptString(tokens.refreshToken).toString('base64'); }
        catch { this.pending = null; this.note('keyring'); this.changed(); void this.revoke(tokens.refreshToken); return; }
        // A new account: anything still in flight for the previous one is dropped.
        const epoch = ++this.epoch;
        this.refreshing = null;
        this.access = { token: tokens.accessToken, expiresAt: this.now() + tokens.expiresIn * 1000 };
        this.store.set(KEY, { encryptedRefreshToken, scopes: [...SCOPES], name: null });
        this.pending = null;
        this.note(null);
        this.log('google.signin', 'signed-in');
        this.changed();
        // A first name to show ("Signed in as Ben"), from the YouTube channel; best effort.
        try { const name = await this.channelName(); if (name && this.saved() && this.epoch === epoch) this.store.set(KEY, { ...this.saved(), name }); } catch { /* "Signed in" alone */ }
        this.changed();
    }

    async channelName() {
        const url = `${ENDPOINTS.channels}?${new URLSearchParams({ part: 'snippet', mine: 'true', maxResults: '1' })}`;
        const { status, json } = await this.api(url, SMALL_BODY);
        if (status !== 200 || !isPlainObject(json) || !Array.isArray(json.items)) return null;
        const item = json.items[0];
        return isPlainObject(item) && isPlainObject(item.snippet) ? firstName(item.snippet.title) : null;
    }

    /** The refresh token from the keyring; throws when signed out or it can't be unlocked. */
    refreshToken() {
        const saved = this.saved();
        if (!saved) throw new GoogleError('signed-out');
        if (!this.secure()) throw new GoogleError('keyring');
        try { return this.safeStorage.decryptString(Buffer.from(saved.encryptedRefreshToken, 'base64')); }
        catch { throw new GoogleError('keyring'); }
    }

    /** A valid access token, refreshed when it is about to run out. One refresh at a time. */
    async accessToken({ force = false } = {}) {
        if (!force && this.access && this.access.expiresAt - 60000 > this.now()) return this.access.token;
        if (!this.refreshing) {
            this.refreshing = this.refresh().finally(() => { this.refreshing = null; });
        }
        return this.refreshing;
    }

    async refresh() {
        const refreshToken = this.refreshToken(), credentials = this.credentials(), epoch = this.epoch;
        const { status, json } = await requestJson(this.fetchImpl, ENDPOINTS.token, { method: 'POST', form: { ...credentials, refresh_token: refreshToken, grant_type: 'refresh_token' } });
        // Signed out (or signed in again) while Google answered: this reply belongs to an account
        // that is gone. Nothing goes back into memory or the store.
        if (this.epoch !== epoch || !this.saved()) {
            if (status === 200 && isPlainObject(json) && typeof json.refresh_token === 'string' && json.refresh_token !== refreshToken) void this.revoke(json.refresh_token);
            this.log('google.refresh', 'discarded');
            throw new GoogleError('signed-out');
        }
        if (status !== 200) {
            const error = oauthError(json);
            // The person removed Nodie's access (myaccount.google.com/permissions), or it lapsed.
            if (error === 'invalid_grant') { this.forget(); this.note('revoked', 'google.refresh'); this.changed(); throw new GoogleError('revoked'); }
            const code = error === 'invalid_client' || error === 'unauthorized_client' ? 'client' : 'failed';
            this.log('google.refresh', code);
            throw new GoogleError(code);
        }
        const tokens = validateTokens(json, { needRefresh: false });
        this.access = { token: tokens.accessToken, expiresAt: this.now() + tokens.expiresIn * 1000 };
        // Google may rotate the refresh token: keep the new one.
        if (tokens.refreshToken && tokens.refreshToken !== refreshToken) {
            try { this.store.set(KEY, { ...this.saved(), encryptedRefreshToken: this.safeStorage.encryptString(tokens.refreshToken).toString('base64') }); } catch { /* the old one still works until Google says otherwise */ }
        }
        this.log('google.refresh', 'ok');
        return this.access.token;
    }

    /** A YouTube Data API GET with the access token; one retry with a fresh token on 401. */
    async api(url, maxBytes) {
        let reply = await requestJson(this.fetchImpl, url, { bearer: await this.accessToken(), maxBytes });
        if (reply.status === 401) reply = await requestJson(this.fetchImpl, url, { bearer: await this.accessToken({ force: true }), maxBytes });
        return reply;
    }

    /**
     * The channels this account subscribes to: [{ id, title }], sorted by title, at most
     * MAX_CHANNELS. truncated: there were more than that. Nothing else from YouTube is kept.
     */
    async subscriptions() {
        if (this.fetching) throw new GoogleError('busy');
        this.fetching = true;
        try {
            const found = new Map();
            let pageToken = null, pages = 0, truncated = false;
            do {
                const query = { part: 'snippet', mine: 'true', maxResults: String(PAGE_SIZE), order: 'alphabetical' };
                if (pageToken) query.pageToken = pageToken;
                const { status, json } = await this.api(`${ENDPOINTS.subscriptions}?${new URLSearchParams(query)}`, PAGE_BODY);
                if (status === 401) { this.log('google.subscriptions', 'unauthorised'); throw new GoogleError('revoked'); }
                if (status === 403 && apiDisabled(json)) { this.log('google.subscriptions', 'api-disabled'); throw new GoogleError('api-disabled'); }
                if (status === 403) { this.log('google.subscriptions', 'forbidden'); throw new GoogleError('refused'); }
                if (status !== 200) { this.log('google.subscriptions', `http-${status}`); throw new GoogleError('failed'); }
                const page = validateSubscriptionsPage(json);
                for (const channel of page.channels) {
                    if (found.size >= MAX_CHANNELS) { truncated = true; break; }
                    if (!found.has(channel.id)) found.set(channel.id, channel);
                }
                pageToken = page.next;
                pages += 1;
            } while (pageToken && !truncated && found.size < MAX_CHANNELS && pages < MAX_PAGES);
            if (pageToken) truncated = true;
            const channels = [...found.values()].sort((a, b) => a.title.localeCompare(b.title, 'en-GB', { sensitivity: 'base' }));
            this.log('google.subscriptions', truncated ? 'truncated' : 'ok');
            return { channels, truncated };
        } finally { this.fetching = false; }
    }

    forget() { this.epoch += 1; this.store.delete(KEY); this.access = null; this.refreshing = null; }

    /** Tell Google to drop a token. True when Google confirmed (or had already forgotten it). */
    async revoke(token) {
        try {
            const { status, json } = await requestJson(this.fetchImpl, ENDPOINTS.revoke, { method: 'POST', form: { token } });
            // invalid_token: Google had already forgotten it.
            return status === 200 || (status === 400 && oauthError(json) === 'invalid_token');
        } catch { return false; }
    }

    /**
     * Sign out: revoke the token at Google, then delete it here whatever Google says, so Nodie is
     * signed out either way. revoked: false means Google couldn't be told (the person can remove
     * Nodie at myaccount.google.com/permissions).
     */
    async signOut() {
        this.cancelSignIn({ quiet: true });
        let token = null;
        try { token = this.refreshToken(); } catch { token = this.access?.token || null; }
        let revoked = false;
        // Forgotten first, so a refresh finishing during the revoke can't put the account back.
        this.forget();
        if (token) revoked = await this.revoke(token);
        this.note(null);
        this.log('google.signout', revoked ? 'revoked' : token ? 'revoke-failed' : 'local');
        this.changed();
        return { ...this.status(), revoked };
    }
}

function defaultWait(ms, signal) {
    return new Promise(resolve => {
        if (signal?.aborted) return resolve();
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
}

module.exports = { GoogleAccount, GoogleError, requestJson, validateDeviceCode, validateTokens, validateSubscriptionsPage, firstName, cleanTitle, SCOPES, ENDPOINTS, MAX_CHANNELS, KEY, MESSAGES };
