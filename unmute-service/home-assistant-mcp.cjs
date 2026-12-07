/**
 * Home Assistant MCP stdio bridge for the Unmute backend. Unmute spawns this per tool call
 * with HA_URL/HA_TOKEN from the private generated MCP config. Device changes additionally need
 * the real transcribed turn (NODIE_HA_TURN, set by home_assistant_context.py from chat history,
 * never by the model) to pass the fail-closed intent check. No logs, URLs or tokens are emitted.
 */
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const core = require('./home-assistant.cjs');

// The authorising turn comes from the backend's own chat history, never from tool arguments.
const { currentTurn } = require('./turn-intent.cjs');
function createHomeAssistantServer({ env = process.env, fetchImpl = fetch, now = () => Date.now(), sleep } = {}) {
    const server = new Server({ name: 'nodie-home-assistant', version: '1.0.0' }, { capabilities: { tools: {} } });
    // Music tools exist only when the owner configured music players (HA_MUSIC).
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: env.HA_MUSIC ? [...core.tools, ...core.musicTools] : core.tools }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        let result;
        try {
            const ha = new core.HomeAssistant({ url: env.HA_URL, token: env.HA_TOKEN, exclude: JSON.parse(env.HA_EXCLUDE || '[]'), ...(env.HA_MUSIC ? { music: JSON.parse(env.HA_MUSIC) } : {}), allowRemote: ['1', 'true', 'yes'].includes(String(env.HA_ALLOW_REMOTE || '').toLowerCase()), fetchImpl, now, ...(sleep ? { sleep } : {}), budgetMs: 7500, requestTimeoutMs: 2500 });
            const authorize = proposal => core.checkControlIntent({ fetchImpl, url: env.HA_INTENT_LLM_URL, model: env.HA_INTENT_LLM_MODEL, turn: currentTurn(env, now()), proposal, timeoutMs: 3500, numCtx: Number.parseInt(env.HA_INTENT_NUM_CTX, 10) || 8192 });
            result = await core.runTool(ha, request.params.name, request.params.arguments ?? {}, { authorize });
        } catch { result = { status: 'unavailable', reason: 'Home Assistant is not configured.' }; }
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
    return server;
}
async function run() {
    const server = createHomeAssistantServer();
    process.stdin.on('end', () => process.exit(0));
    await server.connect(new StdioServerTransport());
}
if (require.main === module) run().catch(() => { process.stderr.write('Home Assistant bridge failed\n'); process.exitCode = 1; });
module.exports = { createHomeAssistantServer, currentTurn };
