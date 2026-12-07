/**
 * Connections the owner sets up in Settings (lib/connection-kinds.js): saved in Nodie's settings
 * store, with every secret (and nothing else) encrypted by the OS keyring through Electron's
 * safeStorage, the same way as the memory password (lib/memory-settings.js). No keyring means
 * nothing is saved: a secret is never written in plain text by this store.
 *
 * What goes back to the page (`settings`) is the shown fields and, for each secret, only whether
 * one is saved. A blank secret field keeps the saved one, but only for the same address (scheme,
 * host and port): a saved key is never sent anywhere else. Test, save and remove answer with fixed
 * codes only.
 *
 * `apply` gives the voice service the saved connections the same way the prepare-*.cjs scripts do.
 * The voice service can only read its tools' keys from generated/mcp.json, so that file holds them
 * in plain text, as with the scripts: mode 600, mounted read-only into the container. It rewrites
 * only the entries this screen owns, never restarts anything, and the page then says to restart the
 * voice service. Removing a connection here leaves its key in that file until the next Send.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { KINDS, ConnectionError, checkAddress, isRemote, origin } = require('./connection-kinds');
const { pinnedFetch } = require('./pinned-fetch');
const { fetchLike } = require('../unmute-service/kit/safe-fetch.cjs');

const STORE_KEY = 'connections', APPLIED_KEY = 'connectionsApplied';
// Form values are text. Secrets and certificates are kept apart and never shown back; every other
// field kind the Settings form shows (helpers.cjs FORM_KINDS) is shown as saved.
const HIDDEN = ['secret', 'certificate'];
const MAX_LENGTH = { certificate: 8192, secret: 8192, text: 256, list: 2048 };
const shown = field => !HIDDEN.includes(field.kind);
// generated/mcp.json names, for the kinds the voice service runs as tools.
// Settings connections with a bridge in the voice service, from the manifests: { id: MCP server name }.
const { withOverlayMarker } = require('../unmute-service/connections/index.cjs');
const SERVER_NAMES = require('../unmute-service/connections/index.cjs').serverNames();
const { listText } = require('../unmute-service/connections/helpers.cjs');
/** Every code a result may carry (modules/settings-copy.js connectionResult has words for each). */
const CODES = new Set(['ok', 'saved', 'removed', 'applied', 'not-saved', 'unknown', 'invalid', 'missing-secret', 'address-changed', 'no-keyring', 'locked', 'remote-host', 'insecure-remote', 'unreachable', 'timeout', 'refused-credentials', 'quota', 'bad-reply', 'tls', 'not-restricted', 'not-whitelisted', 'not-read-only', 'bad-macaroon', 'bad-certificate', 'not-allowed', 'rpc-error', 'no-server-config', 'failed']);
// Shared codes, plus the codes a connection's manifest declares in copy.results.
const code = (error, kind) => CODES.has(error?.code) || kind?.resultCodes?.includes(error?.code) ? error.code : 'failed';
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

class ConnectionStore {
    /**
     * store: electron-store-like { get, set, delete }; safeStorage: Electron's.
     * mcpFile(): generated/mcp.json path; allowRemote(): NODIE_ALLOW_REMOTE_CONNECTIONS; allowRemoteAi(): NODIE_ALLOW_REMOTE_AI
     * (written for a bridge's own AI calls, such as Home Assistant's intent check);
     * voiceMode(): 'local' | 'unmute'; restartNeeded(id): whether local voice only picks it up
     * after a restart (a first Jellyfin connection); fetchImpl / request / lookup: for tests;
     * now: clock; onChange(id): after save/remove.
     */
    constructor({ store, safeStorage, mcpFile = () => null, allowRemote = () => false, allowRemoteAi = () => false, voiceMode = () => 'unmute', restartNeeded = () => false, fetchImpl, request, lookup, now = Date.now, onChange = () => {}, kinds = KINDS }) {
        Object.assign(this, { store, safeStorage, mcpFile, allowRemote, allowRemoteAi, voiceMode, restartNeeded, fetchImpl, request, lookup, now, onChange, kinds });
    }
    secure() { return this.safeStorage.isEncryptionAvailable() && this.safeStorage.getSelectedStorageBackend?.() !== 'basic_text'; }
    all() { const value = this.store.get(STORE_KEY); return value && typeof value === 'object' ? value : {}; }
    kind(id) { if (!Object.hasOwn(this.kinds, id)) throw new ConnectionError('unknown'); return this.kinds[id]; }
    saved(id) { return Boolean(this.all()[id]); }
    /** Whether a saved connection changed after the voice service was last given the saved ones. */
    pendingApply(id) {
        const entry = this.all()[id], applied = this.store.get(APPLIED_KEY) || {};
        return Boolean(entry && SERVER_NAMES[id] && !(applied.at >= entry.savedAt && (applied.ids || []).includes(id)));
    }

    /**
     * Settings with no field in the form, from the kind's private setup file (exclude list, music,
     * time zone, daily limit...). Read-only; a missing, shared or broken file gives none.
     */
    fileExtras(kind) {
        if (!kind.extras || !kind.setupFile) return {};
        try {
            const stat = fs.statSync(kind.setupFile);
            if (!stat.isFile() || stat.size > 64 * 1024 || (process.platform !== 'win32' && (stat.mode & 0o077))) return {};
            return kind.extras(JSON.parse(fs.readFileSync(kind.setupFile, 'utf8')));
        } catch { return {}; }
    }
    /** The saved extras, refreshed from the setup file when it is there. */
    extras(id) { const kind = this.kind(id); return { ...(this.all()[id]?.extra || {}), ...this.fileExtras(kind) }; }

    /** For the page: shown fields, and only *whether* each secret is saved. */
    settings(id) {
        const kind = this.kind(id), entry = this.all()[id];
        const values = {}, saved = {};
        for (const field of kind.fields) {
            const value = entry?.values?.[field.key];
            // A list is one item per line; an array kept by an earlier build is shown the same way.
            if (shown(field)) values[field.key] = typeof value === 'string' ? value : field.kind === 'list' && Array.isArray(value) ? listText(value) : '';
            else saved[field.key] = Boolean(entry?.secrets?.[field.key]);
        }
        return { id, saved: Boolean(entry), values, secrets: saved, secureStorage: this.secure(), pendingApply: this.pendingApply(id) };
    }
    /** The full saved config, secrets decrypted, for the main process only (never sent to a page). */
    config(id) {
        const kind = this.kind(id), entry = this.all()[id];
        if (!entry) return null;
        const input = Object.fromEntries(Object.entries(entry.values || {}).map(([key, value]) => [key, Array.isArray(value) ? listText(value) : value]));
        // legacySecrets: saved by an earlier build for fields this one no longer shows (its normalise decides).
        for (const field of [...kind.fields.filter(f => HIDDEN.includes(f.kind)), ...(kind.legacySecrets || [])]) {
            const stored = entry.secrets?.[field.key];
            if (!stored) continue;
            input[field.key] = field.kind === 'certificate' ? stored : this.decrypt(stored);
        }
        try { return kind.normalise(input, this.extras(id)); } catch { return null; }
    }
    decrypt(value) {
        try { return this.safeStorage.decryptString(Buffer.from(value, 'base64')); }
        catch { throw new ConnectionError('locked'); }
    }

    /**
     * The editor's input, with known string fields only. A blank secret means "keep the saved one",
     * allowed only while the address is the saved one (same scheme, host and port).
     */
    merge(id, input) {
        const kind = this.kind(id), entry = this.all()[id];
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ConnectionError('invalid');
        const keys = kind.fields.map(f => f.key);
        if (Object.keys(input).some(key => !keys.includes(key))) throw new ConnectionError('invalid');
        const addressField = kind.fields.find(f => f.kind === 'address');
        const sameAddress = !addressField || (origin(input[addressField.key]) !== null && origin(input[addressField.key]) === origin(entry?.values?.[addressField.key]));
        const merged = {};
        for (const field of kind.fields) {
            const value = input[field.key] ?? '';
            if (typeof value !== 'string' || value.length > (MAX_LENGTH[field.kind] || 512)) throw new ConnectionError('invalid');
            if (HIDDEN.includes(field.kind) && !value.trim()) {
                const stored = entry?.secrets?.[field.key];
                if (stored && !sameAddress) throw new ConnectionError('address-changed');
                if (stored) merged[field.key] = field.kind === 'certificate' ? stored : this.decrypt(stored);
                else if (field.required) throw new ConnectionError('missing-secret');
            } else merged[field.key] = value;
        }
        return merged;
    }
    async prepare(id, input) {
        const kind = this.kind(id), config = kind.normalise(this.merge(id, input), this.extras(id));
        const checked = await checkAddress(kind, config, { allowRemote: this.allowRemote(), lookup: this.lookup });
        if (checked.refusal) throw new ConnectionError(checked.refusal);
        // Allowed only because the owner opted in: say so.
        const remote = this.allowRemote() ? await isRemote(kind, config, { lookup: this.lookup }) : false;
        return { kind, config, remote, options: this.callOptions(kind, checked.checked) };
    }
    /**
     * Calls go only to the addresses the check approved (no DNS rebinding in between). A kind with
     * no address (the weather API) gets the kit's fetch limited to the hosts it names.
     */
    callOptions(kind, checked) {
        const fetchImpl = this.fetchImpl || (checked ? pinnedFetch(checked) : fetchLike({ allowHosts: kind.allowHosts || [], httpsForRemote: kind.httpsForRemote !== false, timeoutMs: 5000, maxBytes: 1024 * 1024 }));
        return { fetchImpl, request: this.request, ...(checked ? { checked } : {}) };
    }

    /** One read-only call with what is in the editor (blank secrets: the saved ones, same address only). */
    async test(id, input) {
        try {
            const { kind, config, remote, options } = await this.prepare(id, input);
            await kind.test(config, options);
            return { code: 'ok', ...(remote ? { warning: 'remote' } : {}) };
        } catch (error) { return { code: code(error, this.kinds[id]) }; }
    }
    /** Status check of a saved connection (read-only, lightest call; a code is thrown on failure). */
    async check(id) {
        const kind = this.kind(id), config = this.config(id);
        if (!config) throw new ConnectionError('invalid');
        const checked = await checkAddress(kind, config, { allowRemote: this.allowRemote(), lookup: this.lookup });
        if (checked.refusal) throw new ConnectionError(checked.refusal);
        await kind.test(config, { ...this.callOptions(kind, checked.checked), status: true });
    }
    /** What the page should say next: send it to the voice service, or restart Nodie (local voice). */
    next(id) {
        if (this.voiceMode() === 'local') return this.restartNeeded(id) ? { restartNodie: true } : {};
        return SERVER_NAMES[id] ? { send: true } : {};
    }
    async save(id, input) {
        try {
            if (!this.secure()) throw new ConnectionError('no-keyring');
            const { kind, config, remote, options } = await this.prepare(id, input);
            // A connection with testBeforeSave keeps nothing until its test passes.
            if (kind.testBeforeSave) await kind.test(config, options);
            const values = {}, secrets = {};
            for (const field of kind.fields) {
                const value = config[field.key];
                if (value === undefined || value === null || value === '') continue;
                if (shown(field)) values[field.key] = field.kind === 'list' ? listText(value) : String(value);
                else if (field.kind === 'certificate') secrets[field.key] = String(value);
                else {
                    try { secrets[field.key] = this.safeStorage.encryptString(String(value)).toString('base64'); }
                    catch { throw new ConnectionError('no-keyring'); }
                }
            }
            const extra = this.extras(id);
            this.store.set(STORE_KEY, { ...this.all(), [id]: { values, secrets, ...(Object.keys(extra).length ? { extra } : {}), savedAt: this.now() } });
            this.onChange(id);
            return { code: 'saved', ...this.next(id), ...(remote ? { warning: 'remote' } : {}) };
        } catch (error) { return { code: code(error, this.kinds[id]) }; }
    }
    remove(id) {
        this.kind(id);
        const all = { ...this.all() };
        if (!all[id]) return { code: 'not-saved' };
        delete all[id];
        this.store.set(STORE_KEY, all);
        this.onChange(id);
        return { code: 'removed', ...(this.voiceMode() === 'local' ? {} : SERVER_NAMES[id] ? { send: true } : {}) };
    }

    /** The new mcpServers from the current file text, and what this screen now owns. */
    compose(text) {
        const existing = text ? JSON.parse(text) : { mcpServers: {} };
        const servers = { ...(existing.mcpServers && typeof existing.mcpServers === 'object' ? existing.mcpServers : {}) };
        const before = this.store.get(APPLIED_KEY) || {}, written = {}, ids = [];
        for (const [id, name] of Object.entries(SERVER_NAMES)) {
            const config = this.saved(id) ? this.config(id) : null;
            if (config) { servers[name] = withOverlayMarker(this.kinds[id].mcpServer(config, undefined, { allowRemote: this.allowRemote(), allowRemoteAi: this.allowRemoteAi() })); written[name] = hash(servers[name]); ids.push(id); }
            // Gone from Settings: remove the entry only if it is still the one this screen wrote, so
            // an entry a prepare script has since regenerated from a setup file is kept.
            else if (servers[name] && before.hashes?.[name] === hash(servers[name])) delete servers[name];
        }
        return { content: JSON.stringify({ ...existing, mcpServers: servers }), ids, written };
    }
    /**
     * Give the voice service the connections saved here: writes their generated/mcp.json entries
     * and removes the ones this screen wrote before that are now gone. Never restarts it.
     * Written in place (same inode): the file is bind-mounted on its own into the container, and a
     * rename would leave the container reading the old file. It is read again just before writing,
     * so a prepare script that ran in between is not overwritten with stale entries.
     */
    apply() {
        const file = this.mcpFile();
        if (!file || !fs.existsSync(path.dirname(file))) return { code: 'no-server-config' };
        const read = () => { try { return fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; } };
        let result;
        try {
            let text = read();
            result = this.compose(text);
            const again = read();
            if (again !== text) { text = again; result = this.compose(text); }
            fs.writeFileSync(file, result.content, { mode: 0o600 });
            fs.chmodSync(file, 0o600);
        } catch (error) {
            // A saved key the keyring can no longer open: say so, rather than blame the voice service.
            if (error instanceof ConnectionError && ['locked', 'no-keyring'].includes(error.code)) return { code: error.code };
            return { code: 'no-server-config' };
        }
        this.store.set(APPLIED_KEY, { ids: result.ids, hashes: result.written, at: this.now() });
        return { code: 'applied', send: false, restartService: true };
    }
}

module.exports = { ConnectionStore, SERVER_NAMES, STORE_KEY, CODES };
