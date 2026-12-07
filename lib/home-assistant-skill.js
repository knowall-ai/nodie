/**
 * Home Assistant tools for local voice mode (Electron main process). The token stays in the main
 * process: it is read from ~/.config/nodie/home-assistant.json and never sent to the renderer,
 * the model, logs or tool results. Device changes pass the same fail-closed intent check as the
 * Unmute bridge, using the real transcribed turn rather than model-written text.
 */
const os = require('node:os');
const path = require('node:path');
const core = require('../unmute-service/home-assistant.cjs');

const DEFAULT_CONFIG = path.join(os.homedir(), '.config/nodie/home-assistant.json');
const { createLogger } = require('../unmute-service/kit/index.cjs');
const NAMES = new Set([...core.tools, ...core.musicTools].map(t => t.name));

class HomeAssistantSkill {
    /**
     * fetchImpl is a unit-test seam; production uses the kit's pinned fetch for Home Assistant.
     * allowRemote(): the owner's connections switch (allowRemoteConnections), allowRemoteModel():
     * the AI switch for the intent model server. Both come from Nodie's configuration via main.js;
     * this class never reads process.env.
     */
    constructor({ file = DEFAULT_CONFIG, fetchImpl, load = core.loadHomeAssistantConfig, intent = core.checkControlIntent, logger, sleep, allowRemote = () => false, allowRemoteModel = () => false, assistEnabled = () => true, assistLocks = () => false, WebSocketImpl, lookup } = {}) {
        Object.assign(this, { file, fetch: fetchImpl, load, intent, logger, sleep, allowRemote, allowRemoteModel, assistEnabled, assistLocks, WebSocketImpl, lookup });
        this.log = createLogger({ write: (...args) => this.logger?.write(...args) });
        // The same kit tool host as the Unmute bridge: deadline, write gate and untrusted envelope.
        this.host = core.createHomeAssistantHost({ client: () => this.client(), authorize: (proposal, ctx) => this.authorize(proposal, ctx) });
    }
    /**
     * The fail-closed intent check for one device change, with a trace of what it was given and what it decided:
     * codes and counts only, never the words, device names or rooms. source: how the turn reached her (push-to-talk,
     * wake, none); state: which turn fields were present; count: devices proposed; total: distinct device kinds;
     * outcome: whether the request (target, area, all) was passed; code: how the devices were found (room, name, mixed);
     * status: allowed, refused or the failure code.
     */
    async authorize(proposal, ctx) {
        const started = Date.now(), turn = ctx.turn;
        const present = turn ? ['utterance', 'previousUser', 'previousAssistant'].filter(key => typeof turn[key] === 'string' && turn[key].trim()).map(key => ({ utterance: 'utt', previousUser: 'prevu', previousAssistant: 'preva' })[key]) : [];
        const devices = Array.isArray(proposal?.devices) ? proposal.devices : [];
        const trace = status => this.log('home-assistant.intent-check', { action: typeof proposal?.action === 'string' && /^[a-z_]{1,30}$/.test(proposal.action) ? proposal.action : 'other', source: typeof turn?.how === 'string' && ['push-to-talk', 'wake'].includes(turn.how) ? turn.how : 'none', state: present.join('-') || 'no-turn',
            count: devices.length, total: new Set(devices.map(name => String(name).match(/\(([^,)]+)/)?.[1] || '')).size, outcome: proposal?.requested ? (proposal.requested.all ? 'request-all' : 'request') : 'no-request',
            // code: how the devices were found (room, name or mixed; see matchedBy in home-assistant.cjs).
            ...(['room', 'name', 'mixed'].includes(proposal?.requested?.matchedBy) ? { code: proposal.requested.matchedBy } : {}), status, ms: Date.now() - started });
        try { const allowed = await this.intent({ ...(this.fetch ? { fetchImpl: this.fetch } : {}), allowRemote: this.allowRemoteModel() === true, url: ctx.ollamaUrl, model: ctx.model, turn, proposal, signal: ctx.signal }); trace(allowed === true ? 'allowed' : 'refused'); return allowed; }
        catch (error) { trace(typeof error?.code === 'string' ? error.code : 'error'); throw error; }
    }
    client() {
        // Re-check a missing or invalid file each turn so setup needs no restart; log a problem once.
        if (this.ha) return this.ha;
        try {
            const config = this.load(this.file);
            this.ha = config ? new core.HomeAssistant({ ...config, allowRemote: this.allowRemote() === true, fetchImpl: this.fetch, ...(this.sleep ? { sleep: this.sleep } : {}) }) : null;
        } catch (error) {
            this.ha = null;
            if (!this.warned) this.logger?.write('warn', 'home-assistant.config', { code: error.code || 'config-invalid' });
            this.warned = true;
        }
        return this.ha;
    }
    /**
     * An addressed turn through Home Assistant's own matcher (lib/home-assist.js): { say } when it was handled (no model
     * turn), or null for the model. ctx as for call() (turn, ollamaUrl, model, signal) plus how, wakeScore and leads.
     * Off with HA_ASSIST=0; locks only with HA_ASSIST_LOCKS=1.
     */
    async assist(text, ctx = {}) {
        if (this.assistEnabled() === false) return null;
        const ha = this.client();
        if (!ha) return null;
        if (!this.assister || this.assister.ha !== ha) {
            const { HomeAssist } = require('./home-assist');
            this.assister = new HomeAssist({ ha, logger: this.logger, locksEnabled: () => this.assistLocks() === true, ...(this.WebSocketImpl ? { WebSocketImpl: this.WebSocketImpl } : {}), ...(this.lookup ? { lookup: this.lookup } : {}) });
        }
        return this.assister.handle(text, { ...ctx, authorize: proposal => this.authorize(proposal, ctx) });
    }
    /** Take a change waiting for "yes" at the start of a turn; it is offered back through assist()'s ctx.pending. */
    takePending() { const pending = this.assister?.pending || null; if (this.assister) this.assister.pending = null; return pending; }
    /** Offered to the model only when a valid private configuration exists. */
    tools() { const ha = this.client(); return ha ? core.openAiTools('', { music: Boolean(ha.music?.players?.length) }) : []; }
    handles(name) { return NAMES.has(name); }
    /** Status probe for the Settings → Connections registry (see unmute-service/home-assistant-music.cjs). */
    async musicProbe() { const ha = this.client(); return require('../unmute-service/home-assistant-music.cjs').connectionDescriptor.probe(ha); }
    /** Returns the JSON tool-result content for one validated call. */
    async call(name, args, { turn: given, utterance, history = [], ollamaUrl, model, signal }) {
        if (!this.client()) return JSON.stringify({ status: 'unavailable', reason: 'Home Assistant is not configured.' });
        // Local voice passes the turn; built here only for callers that pass the utterance alone.
        const users = history.filter(m => m.role === 'user');
        const turn = given !== undefined ? given : typeof utterance === 'string' && utterance.trim() ? { utterance, previousUser: users.at(-1)?.content || '', previousAssistant: history.at(-1)?.role === 'assistant' ? history.at(-1).content : '' } : null;
        const result = await this.host.call(name, args, { signal, turn, ollamaUrl, model });
        // Debug trail without names, values or credentials (the kit logger drops anything else).
        this.log('home-assistant.tool', { tool: name, ...(['control_home_device', 'control_music'].includes(name) && typeof args?.action === 'string' && Object.hasOwn(core.ACTIONS, args.action) || (name === 'control_music' && ['volume_up', 'volume_down', 'resume', 'pause'].includes(args?.action)) ? { action: args.action } : {}), status: result.status, ...(typeof result.code === 'string' ? { code: result.code } : {}) });
        // A write whose intent check could not run (model server unreachable, or outside the home
        // network on plain http): a warning with its code, so it is never a silent failure.
        if (result.status === 'not-checked') this.log.warn('home-assistant.intent', { tool: name, code: result.code });
        return JSON.stringify(result);
    }
}
module.exports = { HomeAssistantSkill, DEFAULT_CONFIG };
