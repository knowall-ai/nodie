/**
 * Connections the owner sets up in Settings (lib/connection-kinds.js): saved in Nodie's settings
 * store, with every secret (and nothing else) encrypted by the OS keyring through Electron's
 * safeStorage, the same way as the memory password (lib/memory-settings.js). No keyring means
 * nothing is saved: a secret is never written in plain text.
 *
 * What goes back to the page (`settings`) is the shown fields and, for each secret, only whether
 * one is saved. A blank secret field keeps the saved one. Test, save and remove answer with fixed
 * codes only.
 *
 * `apply` gives the voice service the saved connections the same way the prepare-*.cjs scripts do:
 * it rewrites their entries in the private generated/mcp.json (mode 600) and leaves every other
 * entry alone. It never restarts anything: the page then says to restart the voice service.
 */
const fs = require('node:fs');
const path = require('node:path');
const { KINDS, ConnectionError, addressRefusal } = require('./connection-kinds');

const STORE_KEY = 'connections', APPLIED_KEY = 'connectionsApplied';
const SHOWN = ['address', 'text'], HIDDEN = ['secret', 'certificate'];
const MAX_LENGTH = { certificate: 8192, secret: 8192, address: 512, text: 256 };
// generated/mcp.json names, for the kinds the voice service runs as tools.
const SERVER_NAMES = Object.freeze({ 'home-assistant': 'homeassistant', jellyfin: 'jellyfin', weather: 'weather' });

const code = error => error instanceof ConnectionError || typeof error?.code === 'string' && /^[a-z-]{2,30}$/.test(error.code) ? error.code : 'failed';

class ConnectionStore {
    /**
     * store: electron-store-like { get, set, delete }; safeStorage: Electron's.
     * mcpFile(): generated/mcp.json path; allowRemote(): NODIE_ALLOW_REMOTE_CONNECTIONS;
     * fetchImpl / request / lookup: for tests; now: clock; onChange(id): after save/remove.
     */
    constructor({ store, safeStorage, mcpFile = () => null, allowRemote = () => false, fetchImpl, request, lookup, now = Date.now, onChange = () => {}, kinds = KINDS }) {
        Object.assign(this, { store, safeStorage, mcpFile, allowRemote, fetchImpl, request, lookup, now, onChange, kinds });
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

    /** For the page: shown fields, and only *whether* each secret is saved. */
    settings(id) {
        const kind = this.kind(id), entry = this.all()[id];
        const values = {}, saved = {};
        for (const field of kind.fields) {
            if (SHOWN.includes(field.kind)) values[field.key] = typeof entry?.values?.[field.key] === 'string' ? entry.values[field.key] : '';
            else saved[field.key] = Boolean(entry?.secrets?.[field.key]);
        }
        return { id, saved: Boolean(entry), values, secrets: saved, secureStorage: this.secure(), pendingApply: this.pendingApply(id) };
    }
    /** The full saved config, secrets decrypted, for the main process only (never sent to a page). */
    config(id) {
        const kind = this.kind(id), entry = this.all()[id];
        if (!entry) return null;
        const input = { ...entry.values };
        for (const field of kind.fields.filter(f => HIDDEN.includes(f.kind))) {
            const stored = entry.secrets?.[field.key];
            if (!stored) continue;
            input[field.key] = field.kind === 'certificate' ? stored : this.decrypt(stored);
        }
        try { return kind.normalise(input); } catch { return null; }
    }
    decrypt(value) {
        try { return this.safeStorage.decryptString(Buffer.from(value, 'base64')); }
        catch { throw new ConnectionError('locked'); }
    }

    /** The editor's input, with known string fields only; a blank secret means "keep the saved one". */
    merge(id, input) {
        const kind = this.kind(id), entry = this.all()[id];
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ConnectionError('invalid');
        const keys = kind.fields.map(f => f.key);
        if (Object.keys(input).some(key => !keys.includes(key))) throw new ConnectionError('invalid');
        const merged = {};
        for (const field of kind.fields) {
            const value = input[field.key] ?? '';
            if (typeof value !== 'string' || value.length > MAX_LENGTH[field.kind]) throw new ConnectionError('invalid');
            if (HIDDEN.includes(field.kind) && !value.trim()) {
                const stored = entry?.secrets?.[field.key];
                if (stored) merged[field.key] = field.kind === 'certificate' ? stored : this.decrypt(stored);
                else if (field.required) throw new ConnectionError('missing-secret');
            } else merged[field.key] = value;
        }
        return merged;
    }
    async prepare(id, input) {
        const kind = this.kind(id), config = kind.normalise(this.merge(id, input));
        const refusal = await addressRefusal(kind, config, { allowRemote: this.allowRemote(), lookup: this.lookup });
        if (refusal) throw new ConnectionError(refusal);
        // Allowed only because the owner opted in: say so.
        const remote = !kind.remote && config.url && this.allowRemote() ? await addressRefusal(kind, config, { lookup: this.lookup }) === 'remote-host' : false;
        return { kind, config, remote };
    }

    /** One read-only call with what is in the editor (blank secrets: the saved ones). */
    async test(id, input) {
        try {
            const { kind, config, remote } = await this.prepare(id, input);
            await kind.test(config, { fetchImpl: this.fetchImpl, request: this.request });
            return { code: 'ok', ...(remote ? { warning: 'remote' } : {}) };
        } catch (error) { return { code: code(error) }; }
    }
    /** Status check of a saved connection with its saved config (read-only; code thrown on failure). */
    async check(id) {
        const config = this.config(id);
        if (!config) throw new ConnectionError('invalid');
        await this.kind(id).test(config, { fetchImpl: this.fetchImpl, request: this.request });
    }
    async save(id, input) {
        try {
            if (!this.secure()) throw new ConnectionError('no-keyring');
            const { kind, config, remote } = await this.prepare(id, input);
            // Bitcoin Core and LND: only a connection proven read-only is kept.
            if (kind.testBeforeSave) await kind.test(config, { fetchImpl: this.fetchImpl, request: this.request });
            const values = {}, secrets = {};
            for (const field of kind.fields) {
                const value = config[field.key];
                if (value === undefined || value === null || value === '') continue;
                if (SHOWN.includes(field.kind)) values[field.key] = String(value);
                else if (field.kind === 'certificate') secrets[field.key] = String(value);
                else {
                    try { secrets[field.key] = this.safeStorage.encryptString(String(value)).toString('base64'); }
                    catch { throw new ConnectionError('no-keyring'); }
                }
            }
            this.store.set(STORE_KEY, { ...this.all(), [id]: { values, secrets, savedAt: this.now() } });
            this.onChange(id);
            return { code: 'saved', restart: Boolean(SERVER_NAMES[id]), ...(remote ? { warning: 'remote' } : {}) };
        } catch (error) { return { code: code(error) }; }
    }
    remove(id) {
        this.kind(id);
        const all = { ...this.all() };
        if (!all[id]) return { code: 'not-saved' };
        delete all[id];
        this.store.set(STORE_KEY, all);
        this.onChange(id);
        return { code: 'removed', restart: Boolean(SERVER_NAMES[id]) };
    }

    /**
     * Give the voice service the connections saved here: writes their generated/mcp.json entries
     * (and removes the ones this screen wrote before and that are now gone). Never restarts it.
     */
    apply() {
        const file = this.mcpFile();
        if (!file || !fs.existsSync(path.dirname(file))) return { code: 'no-server-config' };
        let existing = { mcpServers: {} };
        try { existing = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') return { code: 'no-server-config' }; }
        const servers = { ...(existing.mcpServers && typeof existing.mcpServers === 'object' ? existing.mcpServers : {}) };
        const before = this.store.get(APPLIED_KEY)?.ids || [], ids = [];
        for (const [id, name] of Object.entries(SERVER_NAMES)) {
            const config = this.saved(id) ? this.config(id) : null;
            if (config) { servers[name] = this.kinds[id].mcpServer(config); ids.push(id); }
            else if (before.includes(id)) delete servers[name];
        }
        try {
            fs.writeFileSync(file, JSON.stringify({ ...existing, mcpServers: servers }), { mode: 0o600 });
            fs.chmodSync(file, 0o600);
        } catch { return { code: 'no-server-config' }; }
        this.store.set(APPLIED_KEY, { ids, at: this.now() });
        return { code: 'applied', restart: true };
    }
}

module.exports = { ConnectionStore, SERVER_NAMES, STORE_KEY };
