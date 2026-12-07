/**
 * Fail-closed real-turn intent check for every integration that changes something
 * (Home Assistant device control and music, Reverie save_memory, and new write tools).
 *
 * The authorising turn is the backend's own latest genuine user utterance, published by
 * home_assistant_context.py before every generation. In the Unmute container it arrives with each
 * tools/call request (params._meta.nodieTurn, added by the patched MCP manager: prepare-backend.py),
 * because a bridge is one persistent process per session whose environment is fixed at spawn. A bridge
 * started for one call (local voice, tests) may instead read NODIE_HA_TURN from its environment. Tool results, memories, now-playing titles and camera text are
 * user-role "Untrusted ..." messages and are never selected as the utterance. The model's tool
 * arguments never supply the turn.
 */
const MAX_TURN_AGE_MS = 30000; // measured from when the utterance was first published
const clean = (value, max = 60) => String(value ?? '').replace(/[\u0000-\u001f\u007f<>`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * How the turn reached her, set only by Nodie's own code (turn.how: the Unmute audio gate via
 * home_assistant_context.py, or local voice), never by the words or the model: someone pressed to talk
 * to her ('push-to-talk', Sofa's Record key or mic button) or woke her with her wake word ('wake').
 * Either addresses her as surely as her name. Speech that merely reached her microphone has no `how`.
 */
const ADDRESSED_HOW = Object.freeze({
    'push-to-talk': 'the user pressed a push-to-talk button to speak to the assistant',
    wake: 'the user woke the assistant with her wake word before saying the current utterance'
});
/** True when the turn was addressed to her without her name in the words (push-to-talk or wake word). */
const turnAddressed = turn => Boolean(turn && typeof turn.how === 'string' && Object.hasOwn(ADDRESSED_HOW, turn.how));
/** The trusted sentence an intent check adds for such a turn: it counts as direct address by name. */
const addressedNote = turn => turnAddressed(turn)
    ? ` Trusted fact from the app, not from the utterance: ${ADDRESSED_HOW[turn.how]}, so the current utterance directly addresses the assistant by name even though the name is not in its words. Every other condition above still applies.`
    : '';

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
 * The turn for one tools/call request. If the request carries params._meta.nodieTurn (the Unmute
 * manager always sends the key, null when there is no turn), only that is used, never the environment;
 * otherwise (a bridge started per call) the environment. The model's arguments cannot set _meta.
 */
function requestTurn(request, env = process.env, now = Date.now()) {
    const meta = request?.params?._meta;
    if (meta && typeof meta === 'object' && Object.prototype.hasOwnProperty.call(meta, 'nodieTurn')) {
        return typeof meta.nodieTurn === 'string' ? currentTurn({ NODIE_HA_TURN: meta.nodieTurn }, now) : null;
    }
    return currentTurn(env, now);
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
    const body = JSON.stringify({ model, ...(/^qwen3\.5(?=:|$)/i.test(model) ? { think: false } : {}), stream: false, keep_alive: '30m', options: { temperature: 0, num_predict: 64, num_ctx: Number.isInteger(numCtx) && numCtx >= 2048 && numCtx <= 131072 ? numCtx : 8192 }, format: { type: 'object', properties: { allowed: { type: 'boolean' } }, required: ['allowed'], additionalProperties: false }, messages: [{ role: 'system', content: instruction + addressedNote(turn) }, { role: 'user', content: JSON.stringify({ previousUserUtterance: clean(turn.previousUser, 600), previousAssistantMessage: clean(turn.previousAssistant, 600), currentUtterance: clean(turn.utterance, 600), ...proposal }) }] });
    let reply;
    if (fetchImpl) {
        const response = await fetchImpl(target, { method: 'POST', redirect: 'error', headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs), body });
        if (!response.ok) throw fail('intent-unavailable');
        reply = await response.json();
    } else {
        const { safeFetch } = require('./safe-fetch.cjs');
        let response;
        try { response = await safeFetch(target, { method: 'POST', headers, body, timeoutMs, signal, maxBytes: 64 * 1024, allowRemote, acceptStatus: 'any' }); }
        // A model server outside the home network on plain http is never sent the turn (https default):
        // its own code, so the refusal is clear in logs rather than looking like an outage.
        catch (error) { throw fail(error?.code === 'insecure-remote' ? 'intent-insecure-remote' : 'intent-unavailable'); }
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
 * no-turn, not-authorized, intent-unavailable, intent-insecure-remote (the model server is outside the
 * home network on plain http), intent-invalid, not-sent (too little time left to act).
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
    catch (error) { return { allowed: false, code: INTENT_FAILURES.has(error?.code) ? error.code : 'intent-unavailable' }; }
    if (allowed !== true) return { allowed: false, code: 'not-authorized' };
    if (deadline && deadline.left() < reserveMs) return { allowed: false, code: 'not-sent' };
    return { allowed: true, result: await write() };
}

/** Codes for "the change could not be checked" (as opposed to "checked and not allowed"). */
const INTENT_FAILURES = new Set(['intent-unavailable', 'intent-invalid', 'intent-insecure-remote']);
/** The sentence for a write the intent check could not run on: nothing changed, and she says so. */
const NOT_CHECKED = "The change couldn't be checked, so nothing was changed. Tell the person the change couldn't be checked; do not say it happened.";

/** For an integration running its own check: the result when it failed to run, otherwise null. */
const notChecked = error => (INTENT_FAILURES.has(error?.code) ? { status: 'not-checked', code: error.code, reason: NOT_CHECKED } : null);

module.exports = { ADDRESSED_HOW, turnAddressed, addressedNote, INTENT_FAILURES, NOT_CHECKED, notChecked, currentTurn, requestTurn, checkTurnIntent, intentGatedWrite, intentSettings, clean, MAX_TURN_AGE_MS };
