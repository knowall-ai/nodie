/**
 * Fail-closed real-turn intent check shared by the Unmute MCP bridges that change state
 * (Home Assistant device control and Reverie save_memory).
 *
 * The authorising turn is the backend's own latest genuine user utterance, published by
 * home_assistant_context.py into NODIE_HA_TURN before every generation. Tool results, memories,
 * now-playing titles and camera text are user-role "Untrusted ..." messages and are never
 * selected as the utterance. The model's tool arguments never supply the turn.
 */
const MAX_TURN_AGE_MS = 30000; // measured from when the utterance was first published
const clean = (value, max = 60) => String(value ?? '').replace(/[\u0000-\u001f\u007f<>`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** The real transcribed turn from the inherited environment, or null when missing or stale. */
function currentTurn(env = process.env, now = Date.now()) {
    try {
        const turn = JSON.parse(env.NODIE_HA_TURN || 'null');
        if (!turn || typeof turn.utterance !== 'string' || !Number.isFinite(turn.at)) return null;
        const age = now - turn.at * 1000;
        return age >= -5000 && age <= MAX_TURN_AGE_MS ? turn : null;
    } catch { return null; }
}

/**
 * Ask the conversation's own LLM for a strict {allowed: boolean} decision about `proposal`.
 * Returns false with no turn or no checker; throws on a malformed or failed reply, which callers
 * treat as refusal.
 */
async function checkTurnIntent({ fetchImpl = fetch, url, model, instruction, turn, proposal, timeoutMs = 4000, signal, numCtx = 8192 }) {
    if (!url || !model || !instruction || !turn || typeof turn.utterance !== 'string' || !turn.utterance.trim()) return false;
    const response = await fetchImpl(url.replace(/\/$/, '') + '/api/chat', { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs), body: JSON.stringify({ model, ...(/^qwen3\.5(?=:|$)/i.test(model) ? { think: false } : {}), stream: false, keep_alive: '30m', options: { temperature: 0, num_predict: 64, num_ctx: Number.isInteger(numCtx) && numCtx >= 2048 && numCtx <= 131072 ? numCtx : 8192 }, format: { type: 'object', properties: { allowed: { type: 'boolean' } }, required: ['allowed'], additionalProperties: false }, messages: [{ role: 'system', content: instruction }, { role: 'user', content: JSON.stringify({ previousUserUtterance: clean(turn.previousUser, 600), previousAssistantMessage: clean(turn.previousAssistant, 600), currentUtterance: clean(turn.utterance, 600), ...proposal }) }] }) });
    if (!response.ok) { const error = new Error('intent-unavailable'); error.code = 'intent-unavailable'; throw error; }
    const decision = JSON.parse((await response.json()).message?.content || 'null');
    if (!decision || typeof decision !== 'object' || Array.isArray(decision) || Object.keys(decision).length !== 1 || typeof decision.allowed !== 'boolean') { const error = new Error('intent-invalid'); error.code = 'intent-invalid'; throw error; }
    return decision.allowed;
}

module.exports = { currentTurn, checkTurnIntent, clean, MAX_TURN_AGE_MS };
