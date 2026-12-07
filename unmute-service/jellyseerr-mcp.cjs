/**
 * Jellyseerr MCP stdio bridge for the Unmute backend. Credentials arrive only via the generated
 * private MCP config env. Searching and status are read-only; request_media additionally needs
 * the real transcribed turn (NODIE_HA_TURN, published by home_assistant_context.py from chat
 * history, never by the model) to show Nod.ie asked about this exact title and to pass the
 * fail-closed intent check. No logs, URLs, titles or keys are emitted.
 */
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { createJellyseerr, configFromEnv, checkRequestIntent, TOOLS } = require('./jellyseerr-core.cjs');
const { currentTurn } = require('./turn-intent.cjs');

/** Build the MCP handler; `client` is injectable for transport-level tests. */
function createJellyseerrServer({ env = process.env, fetchImpl = fetch, now = () => Date.now(), client, lookup } = {}) {
    let cached;
    // Validate lazily so a bad config yields a spoken "not set up" instead of a crashed bridge.
    const authorize = proposal => checkRequestIntent({ fetchImpl, url: env.JELLYSEERR_INTENT_LLM_URL, model: env.JELLYSEERR_INTENT_LLM_MODEL, turn: currentTurn(env, now()), proposal, timeoutMs: 3500, numCtx: Number.parseInt(env.JELLYSEERR_INTENT_NUM_CTX, 10) || 8192 });
    const jellyseerr = client || createJellyseerr({ config: () => cached || (cached = configFromEnv(env)), fetchImpl, authorize, lookup });
    const server = new Server({ name: 'nodie-jellyseerr', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        const result = await jellyseerr.call(request.params.name, request.params.arguments ?? {}, { turn: currentTurn(env, now()) });
        return { ...(result.status === 'invalid' ? { isError: true } : {}), content: [{ type: 'text', text: JSON.stringify(result) }] };
    });
    return server;
}

async function run() {
    const server = createJellyseerrServer();
    const close = () => process.exit(0);
    process.on('SIGTERM', close); process.on('SIGINT', close); process.stdin.on('end', close);
    await server.connect(new StdioServerTransport());
}
if (require.main === module) run().catch(() => { process.stderr.write('Jellyseerr bridge failed\n'); process.exitCode = 1; });
module.exports = { createJellyseerrServer };
