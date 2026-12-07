/**
 * Audio gate helpers on the Nod.ie side.
 * - Unmute mode: the backend (unmute-service/audio_gate.py) decides which speech becomes a turn and
 *   emits a text-free `nodie.turn` event; turnLogFields() validates it for the local jsonl log.
 * - Local mode (Whisper + Ollama): localTurnGate() applies the same addressing rules (media playing,
 *   follow-up windows, idle-unaddressed), and repeatsPrevious() catches a reply identical to the previous one.
 * Keep the name pattern and thresholds in step with audio_gate.py.
 */
// Her name: the shared list (modules/name-variants.js); audio_gate.py keeps an identical copy (unit-tested).
const { NAME_SOURCE, SOUNDALIKE_SOURCE } = require('../modules/name-variants');
const NAME = new RegExp(`\\b${NAME_SOURCE}\\b`, 'i');
// Variants that are also ordinary words count only at the start (then a pause or the end) or as an
// end-of-sentence vocative (", naughty?"), so "nobody" or "you're so naughty" do not. "Node E" is
// not an ordinary phrase, so at the start it counts without a pause.
const GREETING = '^\\W*(?:(?:hey|hi|ok|okay|oi)\\W+)?';
const WEAK_NAME = '(?:node[ -]?e|no[ -]d|naughty|nerdy)';
const WEAK_START = new RegExp(`${GREETING}${WEAK_NAME}(?:\\s*[,!?.:;]|\\s*$)`, 'i');
const WEAK_END = new RegExp(`,\\s*${WEAK_NAME}\\W*$`, 'i');
const START_NAME = new RegExp(`${GREETING}node[ -]e\\b`, 'i');
const FOLLOW_UP_MEDIA_MS = 5000, FOLLOW_UP_MEDIA_AFTER_QUESTION_MS = 10000;
// A media follow-up is short or a question (FOLLOW_UP_MEDIA_MAX_WORDS in audio_gate.py).
const FOLLOW_UP_MEDIA_MAX_WORDS = 12;
// Nothing playing, no name, no push-to-talk and no follow-up window: only an un-named statement of more
// than IDLE_SHORT_WORDS words that does not look aimed at her is dropped without the model
// (`unaddressed-idle`); shorter speech goes to the model. The quiet-room window is IDLE_FOLLOW_UP_MS
// after a reply to speech that was for her (not renewed by replies to other turns); a short yes/no
// within CLARIFY_ANSWER_MS of "Was that for me?" is heard. Values and word lists match audio_gate.py.
const IDLE_SHORT_WORDS = 6, IDLE_MAX_WORDS = 20, IDLE_FOLLOW_UP_MS = 15000, CLARIFY_ANSWER_MS = 10000;
const REQUEST = /\b(?:i need|i want|i'd like|i would like|can i|could i|may i|let's|lets|we need|can we|could we|my name is|call me|i'm called|good (?:morning|afternoon|evening|night))\b/i;
const SHORT_COMMAND = /\b(?:on|off|up|down|please)\W*$/i, SHORT_COMMAND_MAX_WORDS = 4;
const YES_NO = /^\W*(?:yes|yeah|yep|yup|no|nope|nah|it was|i was|i am|i'm|sure|correct|right)\b/i;
const SECOND_PERSON = /\b(?:you|your|yours|you're|youre|you've|you'll|yourself)\b/i;
const QUESTION_WORDS = new Set("what what's whats who who's whos where where's when why how how's is are am can could will would do does did should shall may might have has any which whose".split(' '));
const IMPERATIVES = new Set('open play turn set tell show remind remember forget search put find start pause resume stop call check read give help switch close look explain describe say add make let go skip mute unmute record run take book order list count define spell translate'.split(' '));
const LEADING = new Set('please hey hi ok okay so and um uh er'.split(' '));
const GREETINGS = new Set('hello hi hey hiya morning afternoon evening goodnight night thanks thank cheers'.split(' ')), GREETING_MAX_WORDS = 4;
// Local mode decides after recording and transcription, so allow for that before the window closes.
const LOCAL_CAPTURE_SLACK_MS = 8000, SPOKEN_MS_PER_WORD = 400;
const REPEAT_MIN_WORDS = 4;
const REPEAT_FALLBACK = 'Sorry, was that for me?';
const ADDRESSED_FALLBACK = "Sorry, I didn't catch that.";
const ADDRESSED_NUDGE = '\nThe latest speech was meant for you (they used your name, pressed to talk to you, or are talking with you while you are on screen): answer it in your own words. Do not reply <silent> and do not ask whether it was for you.';
const ASKS_REPEAT = /\b(?:again|repeat|pardon|come again|what did you say|say that)\b/i;
// "Was that for me?", "Were you talking to me?", "Did you mean me?": a short question (ending "?") with
// "for me", "to me" or ending "me?".
const CLARIFY = /\b(?:for me|to me)\b|\bme\s*\?\s*$/i;
const CLARIFY_MAX_WORDS = 8;
// "That wasn't for me.", "Sorry, that was not meant for me": the model's spoken refusal. It is never
// spoken: it becomes silence (or, on an addressed turn, a regenerated answer). REFUSAL in audio_gate.py.
// The whole reply only: "That wasn't for me to decide, but ..." is an answer, not a refusal.
const REFUSAL = /^\W*(?:sorry\W+)?(?:that|this|it)(?:'s|\s+is|\s+was)(?:n't|\s+not)\s+(?:meant\s+)?for me\W*$/i;
const REFUSAL_MAX_WORDS = 10;
// "Yes", "It is for you", "It was": an answer, soon after her "Was that for me?" (or a turn she judged not
// for her), that says it was for her. The turn is `confirmed`: answered and never silenced, but it is not her
// name, so it never makes commands name-free or counts as "addressed" for skills. FOR_YOU in audio_gate.py.
// The whole answer, or its whole first sentence ("It is for you. Can you turn the lights on?"), must be one of these
// short phrases, after a leading greeting and her name, a trailing name or "please" and punctuation are removed:
// "It's raining outside" or "I bought a gift for you" never confirm, nor does "No, it wasn't for you".
// CONFIRM in audio_gate.py is the same list.
const CONFIRM = /^(?:(?:yes|yeah|yep|yup|sure|correct)(?: (?:it was|it is|it's|that was|i was|i am|i'm)(?: (?:for|talking to|speaking to) you)?)?|(?:it was|it is|it's|that was|that is|that's)(?: for you)?|(?:i was|i am|i'm) (?:talking|speaking) to you|for you)$/;
const FOR_YOU = CONFIRM;
const NAME_LEAD = new RegExp(`^\\W*(?:(?:hey|hi|ok|okay)\\b\\W*)?\\b${NAME_SOURCE}\\b[\\s,.!?:;-]*`, 'i');
const NAME_TAIL = new RegExp(`\\W+${NAME_SOURCE}\\W*$`, 'i');
const confirmsForYou = raw => {
    if (typeof raw !== 'string') return false;
    const first = raw.replace(/\u2019/g, "'").replace(NAME_LEAD, '').split(/[.!?]/).find(part => part.trim()) || '';
    const text = first.replace(NAME_TAIL, '').toLowerCase()
        .replace(/[^a-z']+/g, ' ').trim().replace(/(?:^| )please$/, '').trim();
    return CONFIRM.test(text);
};
// Off screen she asks "Was that for me?" only about speech that clearly looks like a question or request
// to her, and never again within CLARIFY_COOLDOWN_MS (unless she was addressed since). CLARIFY_COOLDOWN_SEC in audio_gate.py.
const CLARIFY_COOLDOWN_MS = 180000;
// Answering one of these opens the follow-up window while media plays.
const OPENS_FOLLOW_UP = ['addressed', 'push-to-talk', 'on-screen', 'confirmed', 'interruption'];
// The model replies with this sentinel when speech was clearly not meant for her (SYSTEM-PROMPT.md).
// Spelling variants match audio_gate.py (_MARKERS): compared lower case, without spaces, after a
// leading thinking block or speaker label.
const SENTINEL_WORDS = ['silent', 'silence', 'silenced', 'staysilent', 'stayssilent', 'remainsilent', 'remainssilent', 'staysquiet', 'noresponse', 'noreply'];
const WRAPS = [['<', '>'], ['</', '>'], ['<', '/>'], ['<<', '>>'], ['<|', '|>'], ['[', ']'], ['[[', ']]'], ['(', ')'], ['*', '*'], ['**', '**'], ['_', '_'], ['{', '}'], ['&lt;', '&gt;'], ['&lt;/', '&gt;']];
const MARKERS = SENTINEL_WORDS.flatMap(w => WRAPS.map(([a, b]) => a + w + b));
const BARE = ['silent', 'silence', 'silenced'];
const SILENT_ANYWHERE = /\s*(?:&lt;|[<[(*{_|])+\s*\/?\s*(?:(?:stays?|remains?)\s*)?(?:silen(?:t|ce|ced)|no\s*(?:response|reply))\s*\/?\s*(?:&gt;|[>\])*}_|])+/gi;
const CONTROL_TOKENS = /<\/?s>|<\|(?:im_start|im_end|endoftext|eot_id|end|assistant)\|>/gi;
const OUTCOMES = ['replied', 'gated', 'merged', 'silent'];
// Thinking codes and latency buckets: the same lists as lib/thinking.js (which requires this module).
const THOUGHTS = ['none', 'auto', 'retry', 'always'];
const THINK_CODES = ['never', 'unsupported', 'follow-up', 'empty', 'not-aimed', 'negated', 'skill', 'reasoning', 'small-talk', 'always', 'budget', 'error'];
/** Coarse latency for the log: under 1 s, 1-3 s, 3-6 s or 6 s and more. */
const latencyBucket = ms => !Number.isFinite(ms) || ms < 0 ? undefined : ms < 1000 ? 'lt1s' : ms < 3000 ? '1-3s' : ms < 6000 ? '3-6s' : '6s-plus';
const REASONS = ['addressed', 'follow-up', 'push-to-talk', 'on-screen', 'confirmed', 'interruption', 'merged', 'open', 'media-unaddressed', 'monologue', 'unaddressed-idle'];

// A real-word soundalike ("Hey Navy, remember ...", "Naughty, what's on?") at the very start, then a command
// or question: a wh-word, an imperative, "can you ...", or a yes/no question that ends with "?".
const SOUNDALIKE_START = new RegExp(`${GREETING}${SOUNDALIKE_SOURCE}\\b[\\s,.!?:;-]*(.*)$`, 'i');
const WH_WORDS = new Set("what what's whats who who's whos where where's when why how how's which whose".split(' '));
function soundalikeAddressed(text) {
    const match = typeof text === 'string' ? text.match(SOUNDALIKE_START) : null;
    if (!match) return false;
    const rest = match[1].trim(), first = words(rest).find(w => !LEADING.has(w)) || '';
    if (!first) return false;
    return WH_WORDS.has(first) || IMPERATIVES.has(first) || ASKS_FOR.test(rest) || (QUESTION_WORDS.has(first) && /\?\s*$/.test(rest));
}
const addressed = text => typeof text === 'string' && (NAME.test(text) || WEAK_START.test(text) || WEAK_END.test(text) || START_NAME.test(text) || soundalikeAddressed(text));
const words = text => (typeof text === 'string' ? text.toLowerCase().match(/[a-z0-9']+/g) : null) || [];
const asksRepeat = text => typeof text === 'string' && ASKS_REPEAT.test(text);
const isClarification = text => typeof text === 'string' && /\?\s*$/.test(text) && words(text).length <= CLARIFY_MAX_WORDS && CLARIFY.test(text.trim());
const isRefusal = text => typeof text === 'string' && words(text).length <= REFUSAL_MAX_WORDS && REFUSAL.test(text);
const isQuestion = text => /\?\s*$/.test(text || '') || QUESTION_WORDS.has(words(text)[0]);
/** Without her name: short, and second person, a question, an imperative or a short greeting. */
function looksAimed(text) {
    const all = words(text);
    if (!all.length || all.length > IDLE_MAX_WORDS) return false;
    return SECOND_PERSON.test(text) || isQuestion(text) || IMPERATIVES.has(all.find(w => !LEADING.has(w)) || '') || (GREETINGS.has(all[0]) && all.length <= GREETING_MAX_WORDS)
        || (all.length <= SHORT_COMMAND_MAX_WORDS && SHORT_COMMAND.test(text)) || REQUEST.test(text) || ASKS_REPEAT.test(text);
}

/** A request or command (not a greeting or thanks): an imperative first word, "can you ...", a first-person request or a short on/off command. */
const ASKS_FOR = /^\W*(?:please\W+)?(?:can|could|would|will) you\b/i;
function isRequest(text) {
    // Her name before the verb ("Nodie, turn it off") does not hide the command.
    const plain = typeof text === 'string' ? text.replace(new RegExp(NAME.source, 'gi'), ' ').replace(/^[\s,.!]+/, '') : '';
    const all = words(plain), first = all.find(w => !LEADING.has(w)) || '';
    if (!all.length || GREETINGS.has(first) || first === 'good') return false;
    return IMPERATIVES.has(first) || ASKS_FOR.test(plain) || REQUEST.test(plain) || (all.length <= SHORT_COMMAND_MAX_WORDS && SHORT_COMMAND.test(plain));
}

/**
 * May she ask "Was that for me?" about this un-addressed speech? Only when it clearly looks like a
 * question or request to her, and not within CLARIFY_COOLDOWN_MS of the last time she asked.
 * lastAt: when she last asked (null after she was addressed). Never for an addressed turn.
 */
function mayClarify(text, { lastAt = null, now = Date.now(), addressedTurn = false } = {}) {
    if (addressedTurn) return false;
    if (lastAt !== null && lastAt !== undefined && now - lastAt < CLARIFY_COOLDOWN_MS) return false;
    return looksAimed(text) && (isQuestion(text) || isRequest(text));
}

/**
 * Local mode: push-to-talk and addressed speech always become a turn. So does speech while she is on
 * screen in a conversation (attention: 'on-screen' or 'follow-up', lib/attention.js) with nothing playing. While media plays, otherwise
 * only a quick reply (short or a question) to her answer to someone who addressed her (never to a
 * follow-up or to her "Was that for me?"). With nothing playing, un-named speech outside the
 * follow-up window is dropped unless it looks aimed at her (`unaddressed-idle`).
 */
function localTurnGate({ text, mediaPlaying, lastReply = null, now = Date.now(), pushToTalk = false, attention = null, silencedAt = null }) {
    if (pushToTalk) return { accept: true, reason: 'push-to-talk' };
    if (addressed(text)) return { accept: true, reason: 'addressed' };
    if (attention && !mediaPlaying) return { accept: true, reason: 'on-screen', attention };
    // "It is for you" just after her "Was that for me?" or a turn she kept silent on: confirmed (answered, not named).
    const asked = (Boolean(lastReply?.clarifying) && now - lastReply.at <= CLARIFY_ANSWER_MS + LOCAL_CAPTURE_SLACK_MS)
        || (silencedAt !== null && now - silencedAt <= CLARIFY_ANSWER_MS + LOCAL_CAPTURE_SLACK_MS);
    if (asked && !mediaPlaying && confirmsForYou(text)) return { accept: true, reason: 'confirmed' };
    const window = lastReply?.asked ? FOLLOW_UP_MEDIA_AFTER_QUESTION_MS : FOLLOW_UP_MEDIA_MS;
    const recent = Boolean(lastReply) && now - lastReply.at <= window + LOCAL_CAPTURE_SLACK_MS;
    if (mediaPlaying) {
        if (lastReply?.opens && recent && (words(text).length <= FOLLOW_UP_MEDIA_MAX_WORDS || isQuestion(text))) return { accept: true, reason: 'follow-up' };
        return { accept: false, reason: 'media-unaddressed' };
    }
    const since = lastReply ? now - lastReply.at : Infinity, aimed = looksAimed(text);
    const idleFollow = Boolean(lastReply?.renews) && since <= IDLE_FOLLOW_UP_MS + LOCAL_CAPTURE_SLACK_MS;
    const answer = Boolean(lastReply?.clarifying) && since <= CLARIFY_ANSWER_MS + LOCAL_CAPTURE_SLACK_MS && YES_NO.test(text);
    if (aimed || idleFollow || answer || words(text).length <= IDLE_SHORT_WORDS) return { accept: true, reason: 'open', aimed };
    return { accept: false, reason: 'unaddressed-idle' };
}

/** When her local reply will roughly have finished playing, whether it asked something, whether
 *  it opens the media follow-up window (it answered someone who addressed her), and whether it was
 *  a clarification (which opens no window at all). */
function replyEnd(reply, now = Date.now(), reason = 'addressed', aimed = false) {
    const clarifying = isClarification(reply);
    // Only a reply to speech that was for her renews the quiet-room window.
    const renews = !clarifying && (OPENS_FOLLOW_UP.includes(reason) || ['merged', 'follow-up'].includes(reason) || aimed === true);
    return { at: now + words(reply).length * SPOKEN_MS_PER_WORD, asked: !clarifying && /\?\s*$/.test(reply || ''), opens: !clarifying && OPENS_FOLLOW_UP.includes(reason), clarifying, renews };
}

/** A sentinel in the middle of a reply ("Okay. <silent>") is never spoken. */
const stripSentinel = reply => typeof reply === 'string' ? reply.replace(SILENT_ANYWHERE, '').replace(/\s+([,.!?;:])/g, '$1').trim() : reply;

function sentinelText(reply) {
    let t = reply.toLowerCase().replace(/\s+/g, '').replace(CONTROL_TOKENS, '').replace(/^<think>[\s\S]*?<\/think>/, '');
    for (const prefix of ['assistant:', 'nodie:', 'nod.ie:']) if (t.startsWith(prefix)) return t.slice(prefix.length);
    return t;
}

/** The reply is, or opens with, the "not for me" sentinel (<silent>, [silent], (stays silent), the bare word as the whole reply ...). */
function isSilentReply(reply) {
    if (typeof reply !== 'string') return false;
    const t = sentinelText(reply), bare = t.replace(/[.!]+$/, '');
    // Also a bare word cut off or wrapped in punctuation: "<silent", "...<silent>", "<|silent|>", "\"silent\"".
    return MARKERS.includes(bare) || BARE.includes(bare) || MARKERS.some(m => t.startsWith(m)) || SENTINEL_WORDS.includes(t.replace(/[^a-z]/g, ''));
}

/** Same words as the previous reply, ignoring case and punctuation. */
function repeatsPrevious(reply, previous) {
    const a = words(reply), b = words(previous);
    return b.length >= REPEAT_MIN_WORDS && a.length === b.length && a.every((w, i) => w === b[i]);
}

/** Text-free fields for the diagnostic log, or null if the event is malformed. */
function turnLogFields(event) {
    if (!event || typeof event !== 'object' || !OUTCOMES.includes(event.outcome) || !REASONS.includes(event.reason)) return null;
    const count = (v, max) => (Number.isInteger(v) && v >= 0 && v <= max ? v : undefined);
    const fields = { status: event.outcome, code: event.reason, interrupted: event.interrupted === true, tool: event.tool === true };
    const latency = count(event.latency_ms, 600000), words = count(event.words, 100000), duration = count(event.duration_ms, 3600000);
    if (latency !== undefined) fields.latencyMs = latency;
    if (words !== undefined) fields.count = words;
    if (duration !== undefined) fields.durationMs = duration;
    // Whether the reply thought first (unmute-service/thinking.py), and a coarse latency bucket.
    if (THOUGHTS.includes(event.thought)) fields.thought = event.thought;
    if (THINK_CODES.includes(event.think_code)) fields.thinkCode = event.think_code;
    const bucket = latencyBucket(latency);
    if (bucket) fields.bucket = bucket;
    return fields;
}

module.exports = { CLARIFY_COOLDOWN_MS, FOR_YOU, confirmsForYou, IDLE_SHORT_WORDS, NAME, isRefusal, mayClarify, soundalikeAddressed, REPEAT_FALLBACK, ADDRESSED_FALLBACK, ADDRESSED_NUDGE, addressed, asksRepeat, isClarification, isQuestion, isRequest, isSilentReply, latencyBucket, localTurnGate, looksAimed, replyEnd, THOUGHTS, THINK_CODES, repeatsPrevious, stripSentinel, turnLogFields };
