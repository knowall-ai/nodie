/**
 * Home Assistant MCP stdio bridge for the Unmute backend, built on the integration kit. Unmute
 * spawns this per tool call with HA_URL/HA_TOKEN from the private generated MCP config. Device
 * changes additionally need the real transcribed turn (sent with each tool call as params._meta.nodieTurn, set by
 * home_assistant_context.py from chat history, never by the model) to pass the fail-closed intent
 * check. No logs, URLs or tokens are emitted.
 */
const kit = require('./kit/index.cjs');
const core = require('./home-assistant.cjs');

// The authorising turn comes from the backend's own chat history, never from tool arguments.
const { currentTurn } = kit;
const CONFIG_VARS = ['HA_URL', 'HA_TOKEN', 'HA_EXCLUDE', 'HA_MUSIC', 'HA_ALLOW_REMOTE', 'HA_INTENT_ALLOW_REMOTE', 'HA_INTENT_LLM_URL', 'HA_INTENT_LLM_MODEL', 'HA_INTENT_NUM_CTX'];

/**
 * env: the configuration (a snapshot in production); turnEnv: where the live turn is read
 * (process.env, which the backend updates before each generation). fetchImpl/lookup are test seams.
 */
function createHomeAssistantServer({ env = process.env, turnEnv = env, fetchImpl, lookup, now = () => Date.now(), sleep } = {}) {
    let ha;
    // One remote switch for the bridge: the prepare step writes HA_ALLOW_REMOTE (the owner's connections opt-in).
    const remote = ['1', 'true', 'yes'].includes(String(env.HA_ALLOW_REMOTE || '').toLowerCase()) || kit.allowRemoteFromEnv(env);
    const client = () => {
        if (ha !== undefined) return ha;
        try {
            ha = new core.HomeAssistant({ url: env.HA_URL, token: env.HA_TOKEN, exclude: JSON.parse(env.HA_EXCLUDE || '[]'), ...(env.HA_MUSIC ? { music: JSON.parse(env.HA_MUSIC) } : {}), allowRemote: remote, fetchImpl, lookup, now, ...(sleep ? { sleep } : {}), budgetMs: 7500, requestTimeoutMs: 2500 });
        } catch { ha = null; }
        return ha;
    };
    // The intent model is an AI endpoint: the AI switch only (HA_INTENT_ALLOW_REMOTE), as in local voice.
    const remoteModel = ['1', 'true', 'yes'].includes(String(env.HA_INTENT_ALLOW_REMOTE || '').toLowerCase()) || ['1', 'true', 'yes'].includes(String(env.NODIE_ALLOW_REMOTE_AI || '').toLowerCase());
    const authorize = (proposal, ctx) => core.checkControlIntent({ ...(fetchImpl ? { fetchImpl } : {}), allowRemote: remoteModel, signal: ctx.signal, url: env.HA_INTENT_LLM_URL, model: env.HA_INTENT_LLM_MODEL, turn: ctx.turn, proposal, timeoutMs: Math.max(1, Math.min(3500, ctx.deadline.left() - 1500)), numCtx: Number.parseInt(env.HA_INTENT_NUM_CTX, 10) || 8192 });
    const host = core.createHomeAssistantHost({ client, authorize });
    // Music tools exist only when the owner configured music players (HA_MUSIC).
    const listed = () => host.tools.filter(tool => env.HA_MUSIC || !core.MUSIC_NAMES.has(tool.name));
    return kit.createMcpServer(host, { name: 'nodie-home-assistant', tools: listed, turn: request => kit.requestTurn(request, turnEnv, now()), isError: () => false });
}
async function run() {
    // Configuration is read into a snapshot and removed from the environment; the turn stays live.
    const env = kit.takeEnv({ names: CONFIG_VARS });
    await kit.serveStdio(createHomeAssistantServer({ env, turnEnv: process.env }), { label: 'Home Assistant bridge' });
}
if (require.main === module) run();
module.exports = { createHomeAssistantServer, currentTurn };
