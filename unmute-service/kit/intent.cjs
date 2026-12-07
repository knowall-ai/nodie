/**
 * Fail-closed real-turn intent check for every integration that changes something
 * (Home Assistant device control and music, Reverie save_memory, and new write tools).
 *
 * The authorising turn is the backend's own latest genuine user utterance, published by
 * home_assistant_context.py into NODIE_HA_TURN before every generation (local voice builds it from
 * the transcribed utterance). Tool results, memories, now-playing titles and camera text are
 * user-role "Untrusted ..." messages and are never selected as the utterance. The model's tool
 * arguments never supply the turn.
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
 * treat as refusal. The request goes through safeFetch (host check, pin, deadline, 64 kB cap);
 * allowRemote is the owner's AI switch for a model server that is not on the local network.
 * fetchImpl: a unit-test seam (a fake fetch called directly).
 */
async function checkTurnIntent({ fetchImpl, url, model, instruction, turn, proposal, timeoutMs = 4000, signal, numCtx = 8192, allowRemote = false }) {
    if (!url || !model || !instruction || !turn || typeof turn.utterance !== 'string' || !turn.utterance.trim()) return false;
    const fail = code => { const error = new Error(code); error.code = code; return error; };
    const target = url.replace(/\/$/, '') + '/api/chat';
    const headers = { 'Content-Type': 'application/json' };
    const body = JSON.stringify({ model, ...(/^qwen3\.5(?=:|$)/i.test(model) ? { think: false } : {}), stream: false, keep_alive: '30m', options: { temperature: 0, num_predict: 64, num_ctx: Number.isInteger(numCtx) && numCtx >= 2048 && numCtx <= 131072 ? numCtx : 8192 }, format: { type: 'object', properties: { allowed: { type: 'boolean' } }, required: ['allowed'], additionalProperties: false }, messages: [{ role: 'system', content: instruction }, { role: 'user', content: JSON.stringify({ previousUserUtterance: clean(turn.previousUser, 600), previousAssistantMessage: clean(turn.previousAssistant, 600), currentUtterance: clean(turn.utterance, 600), ...proposal }) }] });
    let reply;
    if (fetchImpl) {
        const response = await fetchImpl(target, { method: 'POST', redirect: 'error', headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs), body });
        if (!response.ok) throw fail('intent-unavailable');
        reply = await response.json();
    } else {
        const { safeFetch } = require('./safe-fetch.cjs');
        let response;
        try { response = await safeFetch(target, { method: 'POST', headers, body, timeoutMs, signal, maxBytes: 64 * 1024, allowRemote, acceptStatus: 'any' }); }
        catch { throw fail('intent-unavailable'); }
        if (!response.ok) throw fail('intent-unavailable');
        try { reply = response.json(); } catch { throw fail('intent-invalid'); }
    }
    let decision;
    try { decision = JSON.parse(reply?.message?.content || 'null'); } catch { throw fail('intent-invalid'); }
    if (!decision || typeof decision !== 'object' || Array.isArray(decision) || Object.keys(decision).length !== 1 || typeof decision.allowed !== 'boolean') throw fail('intent-invalid');
    return decision.allowed;
}

/** The intent model settings a bridge receives (one set for every write tool; legacy names accepted). */
function intentSettings(env = process.env, prefixes = ['NODIE_INTENT', 'HA_INTENT', 'MEMORY_INTENT']) {
    const pick = suffix => prefixes.map(p => env[`${p}_${suffix}`]).find(v => typeof v === 'string' && v && !v.startsWith('${'));
    // The model server is an AI endpoint: remote only with the owner's AI switch (HA_INTENT_ALLOW_REMOTE is how a bridge
    // receives it). The connections switch (HA_ALLOW_REMOTE) does not count, so the bridge and local voice agree.
    const allowRemote = ['NODIE_ALLOW_REMOTE_AI', 'HA_INTENT_ALLOW_REMOTE'].some(name => ['1', 'true', 'yes'].includes(String(env[name] || '').toLowerCase()));
    return { url: pick('LLM_URL'), model: pick('LLM_MODEL'), numCtx: Number.parseInt(pick('NUM_CTX'), 10) || 8192, allowRemote };
}

/**
 * Run `write()` only after a fresh, genuine turn passes the intent check, inside the call's deadline.
 * Resolves { allowed: true, result } or { allowed: false, code } with code one of:
 * no-turn, not-authorized, intent-unavailable, intent-invalid, not-sent (too little time left to act).
 *   turn: the real turn (currentTurn() in a bridge) — never anything from tool arguments
 *   instruction, proposal: what the checker is asked; proposal strings must already be cleaned
 *   settings: { url, model, numCtx } (intentSettings()); deadline: a kit deadline
 *   reserveMs: time that must remain after the check for the write itself
 */
async function intentGatedWrite({ turn, instruction, proposal, settings = {}, deadline, timeoutMs = 3500, reserveMs = 1500, fetchImpl, check = checkTurnIntent, write }) {
    if (!turn || typeof turn.utterance !== 'string' || !turn.utterance.trim()) return { allowed: false, code: 'no-turn' };
    const budget = Math.min(timeoutMs, deadline ? deadline.left() - reserveMs : timeoutMs);
    if (budget <= 0) return { allowed: false, code: 'not-sent' };
    let allowed;
    try { allowed = await check({ ...(fetchImpl ? { fetchImpl } : {}), url: settings.url, model: settings.model, numCtx: settings.numCtx, allowRemote: Boolean(settings.allowRemote), instruction, turn, proposal, timeoutMs: budget, signal: deadline?.signal }); }
    catch (error) { return { allowed: false, code: error?.code === 'intent-invalid' ? 'intent-invalid' : 'intent-unavailable' }; }
    if (allowed !== true) return { allowed: false, code: 'not-authorized' };
    if (deadline && deadline.left() < reserveMs) return { allowed: false, code: 'not-sent' };
    return { allowed: true, result: await write() };
}

module.exports = { currentTurn, checkTurnIntent, intentGatedWrite, intentSettings, clean, MAX_TURN_AGE_MS };
