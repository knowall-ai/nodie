/**
 * Jellyseerr MCP stdio bridge for the Unmute backend, built on the integration kit. Configuration
 * arrives only via the generated private MCP config env and is read into a snapshot, then removed.
 * request_media additionally needs the real transcribed turn (NODIE_HA_TURN, published by
 * home_assistant_context.py from chat history, never by the model); the kit's host refuses it
 * without one and runs the intent gate. No logs, URLs, titles or keys are emitted.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const kit = require('./kit/index.cjs');
const { createJellyseerrHost, configFromEnv } = require('./jellyseerr-core.cjs');

const INTENT_VARS = ['NODIE_INTENT_LLM_URL', 'NODIE_INTENT_LLM_MODEL', 'NODIE_INTENT_NUM_CTX', 'NODIE_ALLOW_REMOTE_AI', 'NODIE_ALLOW_REMOTE_CONNECTIONS'];
/** A bridge is a new process per call, so request_media's rate limit is counted in a private file. */
function rateFile() {
    const dir = path.join(os.tmpdir(), 'nodie-jellyseerr');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return path.join(dir, 'rate.json');
}

/**
 * config: { state, config } (the snapshot); settings: the host-level env snapshot (switches, intent
 * model); turnEnv: where the live turn is read (process.env, updated by the backend before each
 * generation). fetchImpl/lookup/intentFetch are unit-test seams.
 */
function createJellyseerrServer({ config, settings = {}, turnEnv = process.env, now = () => Date.now(), rateStore, fetchImpl, lookup, intentFetch } = {}) {
    const intent = { settings: kit.intentSettings(settings), ...(intentFetch ? { fetchImpl: intentFetch } : {}) };
    const host = createJellyseerrHost({ config: () => config, allowRemote: kit.allowRemoteFromEnv(settings), intent, rateStore, fetchImpl, lookup });
    return kit.createMcpServer(host, { name: 'nodie-jellyseerr', turn: () => kit.currentTurn(turnEnv, now()) });
}

async function run() {
    // Read first, then remove: child processes never inherit the key; the turn stays live in process.env.
    const config = configFromEnv(process.env);
    const settings = kit.takeEnv({ names: INTENT_VARS });
    let rateStore;
    try { rateStore = kit.fileRateStore(rateFile()); } catch { rateStore = { take: () => false }; } // fail closed
    await kit.serveStdio(createJellyseerrServer({ config, settings, rateStore }), { label: 'Jellyseerr bridge' });
}
if (require.main === module) run();
module.exports = { createJellyseerrServer };
