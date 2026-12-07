/**
 * Read-only Lightning node MCP stdio bridge for the Unmute backend (lightning_summary).
 * It holds no credentials and never contacts the node: it forwards the question and the backend's
 * genuine turn (sent with each tool call as params._meta.nodieTurn, published by home_assistant_context.py, never from the model) to
 * Nodie's main process over the private socket (lightning-tool.cjs askNodie). Nodie reads LND and
 * decides who may hear amounts, using its own live speaker recognition for that turn.
 */
const kit = require('./kit/index.cjs');
const { TOOL, TRUST, NO_GUESS, askNodie } = require('./lightning-tool.cjs');

/** The question's span on the STT audio clock (home_assistant_context.py audio_span), numbers only. */
const audioSpan = a => a && Number.isFinite(a.start) && Number.isFinite(a.end) && a.start >= 0 && a.end > a.start ? { start: a.start, end: a.end } : null;

function createLightningBridgeHost({ ask = askNodie } = {}) {
    return kit.createToolHost({
        id: 'lightning', trust: TRUST, maxChars: 3000, tools: [kit.defineTool(TOOL)], sensitivity: ['public', 'household', 'private'],
        call: async (name, args, ctx) => {
            if (!ctx.turn || typeof ctx.turn.utterance !== 'string' || !ctx.turn.utterance.trim()) return { status: 'unavailable', reason: 'There is no current spoken question to answer.', note: NO_GUESS };
            return ask({ args: args && typeof args === 'object' && !Array.isArray(args) ? args : {}, turn: { utterance: ctx.turn.utterance, at: ctx.turn.at, ...(audioSpan(ctx.turn.audio) ? { audio: audioSpan(ctx.turn.audio) } : {}), ...(typeof ctx.turn.window === 'string' && /^[0-9a-f]{64}$/.test(ctx.turn.window) ? { window: ctx.turn.window } : {}) }, timeoutMs: Math.max(1000, ctx.deadline.left() - 200) });
        },
        timeoutResult: () => ({ status: 'unavailable', reason: 'The Lightning node took too long to answer.', note: NO_GUESS })
    });
}
function createLightningServer({ ask = askNodie, turn = request => kit.requestTurn(request) } = {}) {
    return kit.createMcpServer(createLightningBridgeHost({ ask }), { name: 'nodie-lightning-readonly', turn });
}

if (require.main === module) kit.serveStdio(createLightningServer(), { label: 'Read-only Lightning bridge' });
module.exports = { createLightningServer, createLightningBridgeHost };
