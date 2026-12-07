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
const NAMES = new Set(core.tools.map(t => t.name));

class HomeAssistantSkill {
    constructor({ file = DEFAULT_CONFIG, fetchImpl = fetch, load = core.loadHomeAssistantConfig, intent = core.checkControlIntent, logger, sleep } = {}) {
        Object.assign(this, { file, fetch: fetchImpl, load, intent, logger, sleep });
    }
    client() {
        // Re-check a missing or invalid file each turn so setup needs no restart; log a problem once.
        if (this.ha) return this.ha;
        try {
            const config = this.load(this.file);
            this.ha = config ? new core.HomeAssistant({ ...config, fetchImpl: this.fetch, ...(this.sleep ? { sleep: this.sleep } : {}) }) : null;
        } catch (error) {
            this.ha = null;
            if (!this.warned) this.logger?.write('warn', 'home-assistant.config', { code: error.code || 'config-invalid' });
            this.warned = true;
        }
        return this.ha;
    }
    /** Offered to the model only when a valid private configuration exists. */
    tools() { return this.client() ? core.openAiTools() : []; }
    handles(name) { return NAMES.has(name); }
    /** Returns the JSON tool-result content for one validated call. */
    async call(name, args, { utterance, history = [], ollamaUrl, model, signal }) {
        const ha = this.client();
        if (!ha) return JSON.stringify({ status: 'unavailable', reason: 'Home Assistant is not configured.' });
        const users = history.filter(m => m.role === 'user');
        const turn = { utterance, previousUser: users.at(-1)?.content || '', previousAssistant: history.at(-1)?.role === 'assistant' ? history.at(-1).content : '' };
        const authorize = proposal => this.intent({ fetchImpl: this.fetch, url: ollamaUrl, model, turn, proposal, signal });
        const result = await core.runTool(ha, name, args, { authorize });
        // Debug trail without names, values or credentials.
        this.logger?.write('info', 'home-assistant.tool', { tool: name, ...(name === 'control_home_device' ? { action: String(args?.action).slice(0, 30) } : {}), status: result.status });
        return JSON.stringify(result);
    }
}
module.exports = { HomeAssistantSkill, DEFAULT_CONFIG };
