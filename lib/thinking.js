/**
 * When Nodie thinks before answering (Settings → Advanced → Thinking → "Think before answering").
 *
 *   never   never think: every reply is a fast pass.
 *   auto    (default) think only when it helps, from the heuristics the voice paths already use:
 *           - think first on a request aimed at her that names a skill the fast model often skips
 *             (Home Assistant devices, family memory), or that needs several steps of reasoning;
 *           - on other skill turns (a tool is expected), answer fast and look only at the first
 *             sentence: a tool call or a question back is kept and streamed; a statement made without
 *             the tool (an invented answer) is dropped and the request runs once more with thinking;
 *           - never on small talk, speech not aimed at her, a pure prohibition ("don't turn the lights
 *             off"), or a reply to a tool result.
 *   always  think on every reply except the reply to a tool result.
 *
 * Thinking is capped: a thinking pass that has not started its answer within THINK_BUDGET_MS is
 * abandoned for the fast answer. The thinking text itself is never spoken, saved, logged or shown.
 *
 * unmute-service/thinking.py is the Python twin for the Unmute backend; the decision table is shared
 * through tests/fixtures/thinking-cases.json and the copied patterns are checked to stay identical.
 * Benchmark background: docs/TOOL-BENCHMARK.adoc (nodie-qwen3.5:9b: 72% right tool without thinking,
 * 91% with, but 8 false calls and a p95 of 5.7 s), which is why thinking is targeted rather than on.
 */
const { NAME, addressed, looksAimed, isQuestion, isRequest, isClarification, isSilentReply, latencyBucket, THOUGHTS, THINK_CODES: CODES } = require('./audio-gate');
const { NAME_SOURCE } = require('../modules/name-variants');

const MODES = ['never', 'auto', 'always'];
const DEFAULT_MODE = 'auto';
const THINK_BUDGET_MS = 3000;
// The answer after thinking still has to fit: room for ~3 s of reasoning at ~95 tokens/s plus the reply.
const THINK_NUM_PREDICT = 640;
// A short reply to a question she just asked ("the kitchen one" after "Which light?") continues that request.
const ANSWER_MAX_WORDS = 8;

// Identical to unmute-service/home_assistant_context.py TOPIC (tests/unit/thinking.test.js checks it).
const HOME_TOPIC = /\b(lights?|lamps?|switch(es)?|plugs?|sockets?|fans?|heating|heater|thermostat|temperature|warm(er|th)?|cold(er)?|blinds?|curtains?|shades?|tv|television|telly|speakers?|music|volume|scenes?|doors?|doorbell|lock(ed)?|garage|alarm|windows?|home assistant|motion|camera)\b/i;
// Family memory: the save words of unmute-service/reverie-bridge.cjs REMEMBER_WORDS, then recall cues
// ("what's my...", "do you know who..."): the 9b answered half of these without searching.
const MEMORY_TOPIC = /\b(remember|memori[sz]e|save|note|forget|keep in mind|write (?:it|that|this) down|make a note|jot)\b|\b(?:what|who|when|where)(?:'s| is| are| was| were) (?:my|our)\b|\bdo you know (?:my|our|who|what|when|where)\b|\bwhat did (?:i|we) (?:tell|say)\b|\b(?:my|our) \w+'?s? (?:name|birthday|called)\b/i;
// Several steps of reasoning: explanations, comparisons, planning, advice and arithmetic.
const REASONING = /\b(?:why|explain|how (?:do|does|did|can|could|would|should|come)|what (?:if|would happen|happens if|is the difference|'s the difference)|difference between|compare|pros and cons|step by step|work out|calculate|figure out|plan (?:a|an|my|our|the)|recommend|suggest|should (?:i|we)|which (?:is|would be|one is) (?:better|best|cheaper|quicker|faster)|is it (?:better|worth))\b|\d+\s*(?:[-+*/x×÷]|times|plus|minus|divided by|multiplied by)\s*\d+/i;
const REASONING_MIN_WORDS = 5;
// A prohibition: the utterance opens (after a greeting or her name) with don't / do not / never / no need to.
const LEAD = new RegExp(`^\\W*(?:(?:hey|hi|ok|okay|so|um|please|${NAME_SOURCE})\\W+)*`, 'i');
const PROHIBITION = /^(?:don't|dont|do not|never|no need to)\b/i;
// ... except these, which are requests: "don't forget ...", "never mind, ...", "do not disturb", "don't you think ...".
const NOT_PROHIBITION = /^(?:(?:don't|dont|do not|never) forget|never mind|do not disturb|(?:don't|dont) you)\b/i;
// Clauses after the first: "don't play that again, play some jazz instead" carries a request.
const CLAUSE = /[,.;:!?]+|\b(?:but|instead|just|then|so)\b/i;
// The tool benchmark's hedge words (tools/toolbench/toolbench.py PROMISE): "let me check" is not an answer yet.
// A tag question ("It's cold, isn't it", "..., right") asks even without a question mark.
const TAG_QUESTION = /(?:,|\s)\s*(?:(?:isn't|aren't|wasn't|weren't|won't|wouldn't|don't|doesn't|didn't|can't|couldn't|shouldn't|haven't|hasn't)\s+(?:it|they|there|you|we|he|she|i|that)|right)\W*$/i;
const BUT = /\bbut\b/i;
const PROMISE = /\b(let me|let's|i'll|i will|i'm going to|i am going to|checking|looking|give me a)\b/i;
// An honest "I can't" is an answer, not an invented result.
const REFUSAL = /\b(?:i\s*(?:can't|cannot|can not|am not able|am unable|'m not able|'m unable)|i\s+(?:don't|do not) (?:have (?:access|a way)|know)|i(?:'m| am) not sure|(?:isn't|is not) available|unavailable)\b/i;
// Acknowledgements before the real first sentence ("Sure thing! Which day do you mean?").
const ACK = /^\W*(?:(?:okay|ok|sure|sure thing|alright|all right|right|yes|yeah|got it|of course|certainly|hmm|well|great|no problem|no worries|good question|great question|happy to help|oh|ah|sorry)\W*)+$/i;
const SENTENCE_END = /(?<=[.!?])\s+/;

const normalizeMode = value => MODES.includes(value) ? value : DEFAULT_MODE;
/** Only models whose chat template has a thinking switch (Qwen3 family, incl. the nodie- aliases) get one. */
const supportsThinking = model => typeof model === 'string' && /^(?:[\w.-]+-)?qwen3(?:\.\d+)?(?=:|$)/i.test(model);
const straight = text => String(text ?? '').replace(/[‘’ʼ]/g, "'");
const wordCount = text => (straight(text).toLowerCase().match(/[a-z0-9']+/g) || []).length;

/** A pure prohibition: it opens with don't / never / no need to, and no later clause asks for something. */
function prohibits(text) {
    const rest = straight(text).replace(LEAD, '');
    if (!PROHIBITION.test(rest) || NOT_PROHIBITION.test(rest)) return false;
    return !rest.split(CLAUSE).slice(1).some(clause => clause.trim() && isRequest(clause.trim()));
}

/** Asks for something: a request, or a question (her name before it does not count). */
const asks = text => { const plain = straight(text).replace(new RegExp(NAME.source, 'gi'), ' ').replace(/^[\s,.!]+/, ''); return isRequest(text) || isQuestion(plain) || TAG_QUESTION.test(plain.trim()); };

/** A short reply to a question she just asked ("the kitchen one" after "Which light?"). */
const answersQuestion = (text, previousAssistant) => /\?\s*$/.test(straight(previousAssistant).trim()) && wordCount(text) > 0 && wordCount(text) <= ANSWER_MAX_WORDS;

/**
 * The plan for one reply: when = 'never' | 'first' (think up front) | 'retry' (fast, then think if the
 * first sentence is an invented answer); code says why. Topic flags come from the caller's own detectors:
 *   deepSkill   a skill the fast model often skips matched and is offered (home devices, memory)
 *   skill       another offered skill's topic matched (weather, media, downloads): a tool is expected
 *               when the text asks for something (a request or question) or answers her question
 *   prefetched  the turn's facts were already looked up (node, docker, server, now playing)
 *   followUp    the reply answers a tool result: never thinks, whatever the setting
 *   answering   the text is a short answer to a question she just asked
 */
function plan({ mode, supported = true, text = '', aimed = false, deepSkill = false, skill = false, prefetched = false, followUp = false, answering = false } = {}) {
    mode = normalizeMode(mode);
    if (mode === 'never') return { when: 'never', code: 'never' };
    if (!supported) return { when: 'never', code: 'unsupported' };
    if (followUp) return { when: 'never', code: 'follow-up' };
    if (mode === 'always') return { when: 'first', code: 'always' };
    if (!straight(text).trim()) return { when: 'never', code: 'empty' };
    if (!aimed) return { when: 'never', code: 'not-aimed' };
    if (prohibits(text)) return { when: 'never', code: 'negated' };
    if (deepSkill) return { when: 'first', code: 'skill' };
    if (!prefetched && wordCount(text) >= REASONING_MIN_WORDS && REASONING.test(straight(text))) return { when: 'first', code: 'reasoning' };
    if (skill && (answering || asks(text))) return { when: 'retry', code: 'skill' };
    return { when: 'never', code: 'small-talk' };
}

/**
 * The verdict on a fast reply's first sentence, for a skill turn with no tool call so far: 'keep' (a
 * question back, tag questions included; an honest "I can't" / "I don't know" / "I'm not sure" that no
 * concrete claim follows; <silent>; or nothing but acknowledgements), 'retry' (a statement made without
 * the tool, a claim after an honest opener such as "I'm not sure, but it'll rain" or "I don't know. It'll
 * be sunny.", or only a promise to look that no tool call followed), or null while undecided.
 * final: true when the reply is complete, false while streaming (only finished sentences count),
 * 'capped' when streaming hit its chunk limit (the unfinished sentence counts unless an honest one came first).
 * Acknowledgements, promises and honest openers are read past to the sentence after them.
 */
function firstSentenceVerdict(text, final = true) {
    const t = straight(text).trim();
    if (isSilentReply(t) || isClarification(t)) return 'keep';
    const parts = t.split(SENTENCE_END);
    let promised = false, honest = false;
    const asksBack = s => /\?$/.test(s) || TAG_QUESTION.test(s);
    const claims = c => { const s = c.trim(); return Boolean(s) && !ACK.test(s) && !asksBack(s) && !REFUSAL.test(s) && !PROMISE.test(s); };
    const read = sentences => {
        for (const sentence of sentences) {
            const s = sentence.trim();
            if (!s || ACK.test(s)) continue;
            if (asksBack(s)) return 'keep';
            if (REFUSAL.test(s)) { if (s.split(BUT).slice(1).some(claims)) return 'retry'; honest = true; continue; }
            if (PROMISE.test(s)) { promised = true; continue; }
            return 'retry';
        }
        return null;
    };
    const verdict = read(final === true ? parts : parts.slice(0, -1));
    if (verdict || final === false) return verdict;
    if (final === 'capped' && !honest) { const last = read(parts.slice(-1)); if (last) return last; }
    return promised && !honest ? 'retry' : 'keep';
}

/** After a fast pass on a 'retry' plan with no tool call: is its first sentence an invented answer? */
function needsRetry(turnPlan, { reply = '', toolCalled = false } = {}) {
    if (turnPlan?.when !== 'retry' || toolCalled) return false;
    return firstSentenceVerdict(stripThinking(reply), true) === 'retry';
}

/** The thought logged for a reply: none, auto (thought up front), retry (fast, then thought) or always. */
function thoughtOf(turnPlan, thought) {
    if (!thought) return 'none';
    return turnPlan.code === 'always' ? 'always' : turnPlan.when === 'retry' ? 'retry' : 'auto';
}

/** Aimed at her: her name, push-to-talk, the audio gate's "looks aimed", or a short answer to her question. */
const aimedAt = (text, reason, previousAssistant = '') => ['addressed', 'push-to-talk'].includes(reason) || addressed(text) || looksAimed(text) || answersQuestion(text, previousAssistant);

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

module.exports = { MODES, DEFAULT_MODE, THINK_BUDGET_MS, THINK_NUM_PREDICT, THOUGHTS, CODES, HOME_TOPIC, MEMORY_TOPIC, REASONING, PROHIBITION, NOT_PROHIBITION, CLAUSE, PROMISE, REFUSAL, ACK, TAG_QUESTION, BUT, normalizeMode, supportsThinking, prohibits, asks, answersQuestion, plan, firstSentenceVerdict, needsRetry, thoughtOf, latencyBucket, stripThinking, aimedAt };
