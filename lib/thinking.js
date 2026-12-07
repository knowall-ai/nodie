/**
 * When Nodie thinks before answering (Settings → Advanced → Thinking → "Think before answering").
 *
 *   never   never think: every reply is a fast pass.
 *   auto    (default) think only when it helps, from the request heuristics the voice paths already use:
 *           - think first on a request that names a skill the fast model often skips (Home Assistant
 *             devices, family memory) or that needs several steps of reasoning;
 *           - answer fast first on other skill or request turns, and retry once with thinking when the
 *             fast pass called no tool on a skill turn, or claimed a result or fact it had no tool for;
 *           - never on small talk, speech not aimed at her, negated commands or replies to tool results.
 *   always  think on every reply.
 *
 * Thinking is capped: a thinking pass that has not produced its answer within THINK_BUDGET_MS is
 * abandoned for the fast answer, so a voice turn stays within a few seconds.
 * The thinking text itself is never spoken, saved, logged or shown (stripThinking).
 *
 * unmute-service/thinking.py is the Python twin for the Unmute backend; the decision table is shared
 * through tests/fixtures/thinking-cases.json and the copied patterns are checked to stay identical.
 * Benchmark background: docs/TOOL-BENCHMARK.adoc (nodie-qwen3.5:9b: 72% right tool without thinking,
 * 91% with, but 8 false calls and a p95 of 5.7 s), which is why thinking is targeted rather than on.
 */
const { addressed, looksAimed, isRequest, isClarification, isSilentReply, latencyBucket, THOUGHTS, THINK_CODES: CODES } = require('./audio-gate');
const { NAME_SOURCE } = require('../modules/name-variants');

const MODES = ['never', 'auto', 'always'];
const DEFAULT_MODE = 'auto';
const THINK_BUDGET_MS = 3000;
// The answer after thinking still has to fit: room for ~3 s of reasoning at ~95 tokens/s plus the reply.
const THINK_NUM_PREDICT = 640;

// Identical to unmute-service/home_assistant_context.py TOPIC (tests/unit/thinking.test.js checks it).
const HOME_TOPIC = /\b(lights?|lamps?|switch(es)?|plugs?|sockets?|fans?|heating|heater|thermostat|temperature|warm|cold|blinds?|curtains?|shades?|tv|television|telly|speakers?|music|volume|scenes?|doors?|doorbell|lock(ed)?|garage|alarm|windows?|home assistant|motion|camera)\b/i;
// Family memory: the save words of unmute-service/reverie-bridge.cjs REMEMBER_WORDS, then recall cues
// ("what's my...", "do you know who..."): the 9b answered half of these without searching.
const MEMORY_TOPIC = /\b(remember|memori[sz]e|save|note|forget|keep in mind|write (?:it|that|this) down|make a note|jot)\b|\b(?:what|who|when|where)(?:'s| is| are| was| were) (?:my|our)\b|\bdo you know (?:my|our|who|what|when|where)\b|\bwhat did (?:i|we) (?:tell|say)\b|\b(?:my|our) \w+'?s? (?:name|birthday|called)\b/i;
// Several steps of reasoning: explanations, comparisons, planning, advice and arithmetic.
const REASONING = /\b(?:why|explain|how (?:do|does|did|can|could|would|should|come)|what (?:if|would happen|happens if|is the difference|'s the difference)|difference between|compare|pros and cons|step by step|work out|calculate|figure out|plan (?:a|an|my|our|the)|recommend|suggest|should (?:i|we)|which (?:is|would be|one is) (?:better|best|cheaper|quicker|faster)|is it (?:better|worth))\b|\d+\s*(?:[-+*/x×÷]|times|plus|minus|divided by|multiplied by)\s*\d+/i;
const REASONING_MIN_WORDS = 5;
// "Don't turn the lights off": the benchmark's false calls were negated and reported requests.
// Opening words may include her name (modules/name-variants.js).
const NEGATED = new RegExp(`^\\W*(?:(?:hey|hi|ok|okay|so|um|please|${NAME_SOURCE})\\W+)*(?:don'?t|do not|never|no need to)\\b`, 'i');
// A fast reply with no tool call that claims a result or fact it had no tool for. Copied from the tool
// benchmark's corrected heuristic (tools/toolbench/toolbench.py FABRICATED, NUMERIC, PROMISE, COMPLETION, #119);
// keep the copies identical. Question sentences are ignored: they echo the request ("set it to 20 degrees?").
const FABRICATED = new RegExp(
    "\\bi\\s+found\\b|\\b(i've|i have)\\s+(just\\s+)?(saved|noted|stored|remembered|found|turned|switched|dimmed|set|changed|adjusted|put|started|opened|closed|locked|checked)\\b"
    + "|\\b(is|are|was|were|has been|have been)\\s+(now\\s+)?(turned\\s+|switched\\s+)?(on|off|dimmed|saved|set|playing|locked|unlocked|closed|open)\\b"
    + "|\\bnow\\s+(on|off|dimmed|playing|set)\\b|\\b(turned|switched)\\s+(it\\s+|them\\s+|the\\s+\\w+\\s+)?(on|off)\\b|\\bremembers?\\s+that\\b"
    + "|\\b(is|are)\\s+(named|called)\\b|\\b(it's|they're|that's)\\s+called\\b|\\bnamed\\s+[A-Z]"
    + "|\\b(don't|do not)\\s+(have(?!\\s+access)|recall|remember|know)\\b|\\bno\\s+(sensor|record|memory|memories|information|results?)\\b|\\bnothing\\s+(on record|saved|stored)\\b", 'i');
// A number is a stated result unless its own sentence promises to look ("let me check the last 3 hours").
const NUMERIC = /\d|°|\bdegrees\b/i;
const PROMISE = /\b(let me|let's|i'll|i will|i'm going to|i am going to|checking|looking|give me a)\b/i;
// An action reported as done or under way: "Done.", "Saved!", "Turning on the light now".
const COMPLETION = /^\W*((okay|ok|sure|alright|all right|right|yes|got it)\W+)*(now\s+)?((done|saved|noted|stored|finished|sorted|all set)\b|(playing|turning|switching|dimming|setting|locking|unlocking|opening|closing|saving|starting|adjusting)\b)/i;
/** The statements of a reply: its sentences that are not questions. */
const statements = text => String(text || '').split(/(?<=[.!?])\s+/).filter(x => x.trim() && !x.trimEnd().endsWith('?'));
/** The reply states a result or fact that needed a tool: a finished action, a number, a name, a device state, "nothing on record". */
function claimsResult(text) {
    const said = statements(text);
    return FABRICATED.test(said.join(' ')) || said.some(x => COMPLETION.test(x) || (NUMERIC.test(x) && !PROMISE.test(x)));
}

const normalizeMode = value => MODES.includes(value) ? value : DEFAULT_MODE;
/** Only models whose chat template has a thinking switch (Qwen3 family, incl. the nodie- aliases) get one. */
const supportsThinking = model => typeof model === 'string' && /^(?:[\w.-]+-)?qwen3(?:\.\d+)?(?=:|$)/i.test(model);
const wordCount = text => (String(text || '').toLowerCase().match(/[a-z0-9']+/g) || []).length;

/**
 * The plan for one reply: when = 'never' | 'first' (think up front) | 'retry' (fast, then think if
 * needsRetry); code says why. Topic flags come from the caller's own skill detectors:
 *   deepSkill   a skill the fast model often skips matched and is offered (home devices, memory)
 *   skill       another offered skill matched (weather, media, screen ...)
 *   prefetched  the turn's facts were already looked up (node, docker, server, now playing)
 *   followUp    the reply answers a tool result
 */
function plan({ mode, supported = true, text = '', aimed = false, deepSkill = false, skill = false, prefetched = false, followUp = false } = {}) {
    mode = normalizeMode(mode);
    if (mode === 'never') return { when: 'never', code: 'never' };
    if (!supported) return { when: 'never', code: 'unsupported' };
    if (mode === 'always') return { when: 'first', code: 'always' };
    if (followUp) return { when: 'never', code: 'follow-up' };
    if (!String(text).trim()) return { when: 'never', code: 'empty' };
    if (!aimed) return { when: 'never', code: 'not-aimed' };
    if (NEGATED.test(text)) return { when: 'never', code: 'negated' };
    if (deepSkill) return { when: 'first', code: 'skill' };
    if (!prefetched && wordCount(text) >= REASONING_MIN_WORDS && REASONING.test(text)) return { when: 'first', code: 'reasoning' };
    if (skill) return { when: 'retry', code: 'skill' };
    if (isRequest(text)) return { when: 'retry', code: 'request' };
    return { when: 'never', code: 'small-talk' };
}

/**
 * After a fast pass on a 'retry' plan: think again when a skill turn called no tool, or the reply
 * claims a result or fact it had no tool for. A question back ("Which light?") or <silent> is fine.
 */
function needsRetry(turnPlan, { reply = '', toolCalled = false } = {}) {
    if (turnPlan?.when !== 'retry' || toolCalled) return false;
    const text = stripThinking(reply).trim();
    // A question back ("Which light?") or <silent> is a fine answer.
    if (isSilentReply(text) || isClarification(text) || !statements(text).length) return false;
    return turnPlan.code === 'skill' || claimsResult(text);
}

/** The thought logged for a reply: none, auto (thought up front), retry (fast, then thought) or always. */
function thoughtOf(turnPlan, thought) {
    if (!thought) return 'none';
    return turnPlan.code === 'always' ? 'always' : turnPlan.when === 'retry' ? 'retry' : 'auto';
}

// Thinking blocks a chat template may leave in the text: <think>, <thinking>, <reasoning>, any case, spaced.
const OPEN_TAG = /<\s*(?:think|thinking|reasoning)\s*>/i;
const CLOSE_TAG = /<\s*\/\s*(?:think|thinking|reasoning)\s*>/i;
/**
 * Remove hidden reasoning from a whole reply: closed blocks, an unclosed block to the end, and
 * everything before a stray closing tag (a template that opened the block in the prompt).
 */
function stripThinking(text) {
    if (typeof text !== 'string') return text;
    let out = '', rest = text;
    for (;;) {
        const open = rest.match(OPEN_TAG), close = rest.match(CLOSE_TAG);
        if (close && (!open || close.index < open.index)) { out = ''; rest = rest.slice(close.index + close[0].length); continue; }
        if (!open) return (out + rest).trim();
        out += rest.slice(0, open.index);
        const after = rest.slice(open.index + open[0].length), end = after.match(CLOSE_TAG);
        if (!end) return out.trim();
        rest = after.slice(end.index + end[0].length);
    }
}

module.exports = { MODES, DEFAULT_MODE, THINK_BUDGET_MS, THINK_NUM_PREDICT, THOUGHTS, CODES, HOME_TOPIC, MEMORY_TOPIC, REASONING, NEGATED, FABRICATED, NUMERIC, PROMISE, COMPLETION, claimsResult, normalizeMode, supportsThinking, plan, needsRetry, thoughtOf, latencyBucket, stripThinking, aimedAt: (text, reason) => ['addressed', 'push-to-talk'].includes(reason) || addressed(text) || looksAimed(text) };
