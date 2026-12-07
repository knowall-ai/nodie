/**
 * Honest actions: a reply must not say an action is happening or done ("Sure, opening YouTube on the TV.",
 * "I've turned the lights off.", "Done.") unless a tool in the same turn actually did it.
 *
 * claimsAction(text) finds such a claim in a reply. The voice paths use it only on turns that ran no tool:
 *   - local mode (lib/local-voice.js): the user's own words are tried once on the fast Sofa runner
 *     (SofaScreen.voiceCommand); if that does not handle them, the claim is replaced with an honest line;
 *   - Unmute mode (unmute-service/action_claims.py, the Python twin): a claim with no tool call is replaced
 *     with an honest line before it is spoken. The window's app runner (modules/spoken-controls.js) already
 *     tries every transcript as a screen command, and its result replaces the backend's reply when it handles it.
 * Both are checked against one corpus, tests/fixtures/action-claims.json; keep the patterns identical.
 *
 * Narrow on purpose, in two ways:
 *   - the reply: only her own action counts: first person ("I'm opening", "I've opened", "I'll open"), a sentence
 *     that opens with the action as her doing ("Opening YouTube now", "Sure, turning it up"), or "Done.". A gerund
 *     that is the subject of a sentence ("Playing chess improves concentration") has a verb after it and is not
 *     a claim; nor are described states ("Bluey is now playing on the TV"), questions, refusals or chat;
 *   - the object: the action must act on something actionable (TARGET_WORDS, a known tile or app name, or "it" with
 *     a device-only verb or a request that named a target), so "let me show you an example" is never a claim;
 *   - the turn: only when the user's words looked like a request (looksLikeRequest: an imperative such as "open
 *     YouTube", "can you…", "please", "I want…"); the local path also counts a command the fast parser recognised.
 */
// An acknowledgement before the claim: "Sure, ", "Okay! ", "Of course, ".
const { addressRest, NAME_SOURCE, SOUNDALIKE_SOURCE } = require('../modules/name-variants');
// A greeting and her name or a misheard one ("Hey nerdy, back please"): the only words allowed before a bare navigation word.
// Then an opener it may follow: "please home", "back to home", "my home please".
const BARE_LEAD = "(?:(?:i want|i'd like|i would like|can you|could you|please)\\b\\W*)?(?:(?:back\\s+)?to\\b\\W*)?(?:(?:some|my|our|your|a|an|this|that)\\b\\W*)?";
const ADDRESS_PREFIX_RE = new RegExp(`^\\W*(?:(?:hey|hi|okay|ok)\\b\\W*)?(?:(?:${NAME_SOURCE}|${SOUNDALIKE_SOURCE})\\b\\W*)?` + BARE_LEAD, 'i');
const LEAD = "^\\W*(?:(?:sure thing|sure|okay|ok|alright|all right|right|yes|yeah|of course|certainly|no problem|got it|absolutely|will do|on it|great|perfect)\\b\\W*)*";
const SETTING = "(?:the |your |my |a )?(?:[\\w']+ )?(?:volume|background|theme|channel|settings?|brightness|timer|alarm|temperature|heating)";
const PARTICLE = "(?:[\\w']+ ){0,3}?(?:on|off|up|down)";
// One action-verb table for every form, so the tenses cannot drift: [base, -ing, past]. Kept identical in
// unmute-service/action_claims.py (a test compares the generated patterns).
const VERBS = [
    ['open', 'opening', 'opened'], ['launch', 'launching', 'launched'], ['play', 'playing', 'played'],
    ['start', 'starting', 'started'], ['show', 'showing', '(?:shown|showed)'], ['stop', 'stopping', 'stopped'],
    ['pause', 'pausing', 'paused'], ['resume', 'resuming', 'resumed'], ['mute', 'muting', 'muted'],
    ['unmute', 'unmuting', 'unmuted'], ['close', 'closing', 'closed'], ['skip', 'skipping', 'skipped'],
    ['cast', 'casting', 'cast'], ['record', 'recording', 'recorded'], ['add', 'adding', 'added'],
    ['send', 'sending', 'sent'], ['book', 'booking', 'booked'], ['lower', 'lowering', 'lowered'],
    ['raise', 'raising', 'raised'], ['pull up', 'pulling up', 'pulled up'], ['bring up', 'bringing up', 'brought up'],
    ['switch to', 'switching to', 'switched to']
];
// Verbs that need a particle ("turn it off", "put the football on") or a setting ("set the volume").
const PARTICLE_VERBS = [['turn', 'turning', 'turned'], ['switch', 'switching', 'switched'], ['put', 'putting', 'put']];
const SETTING_VERBS = [['set', 'setting', 'set'], ['change', 'changing', 'changed']];
// Navigation on the TV ("Nodie, go home", "I'll head back now", "taking you back to the home screen"): these may be
// followed by "to"; the target check keeps "I'll go back to your first point" from being a claim.
const NAV_VERBS = [
    ['go back', 'going back', 'went back'], ['go home', 'going home', 'went home'], ['head back', 'heading back', 'headed back'], ['head home', 'heading home', 'headed home'],
    ['return', 'returning', 'returned'], ['take you back', 'taking you back', 'took you back'], ['take me back', 'taking me back', 'took me back'], ['navigate', 'navigating', 'navigated']
];
// Not an action when followed by these ("I'll start with today", "Let me show you how", "Starting tomorrow").
const NOT_AFTER = "(?!\\s+(?:with|by|about|to|from|tomorrow|today|tonight|next|thinking|talking|explaining|over|you how|you what)\\b)";
// Navigation verbs may be followed by "to" ("going back to the home screen").
const NOT_AFTER_NAV = NOT_AFTER.replace('|to|', '|');
/** The action verbs in one form (0 base, 1 -ing, 2 past) as one alternation. */
const verbs = form => '(?:' + [...VERBS.map(v => v[form] + NOT_AFTER), ...NAV_VERBS.map(v => v[form] + NOT_AFTER_NAV), ...PARTICLE_VERBS.map(v => v[form] + ' ' + PARTICLE), ...SETTING_VERBS.map(v => v[form] + ' ' + SETTING)].join('|') + ')\\b';
// "I'm opening YouTube", "I am now turning the lights off" (first person: always her action).
const DOING_I = "^(?:i'm|i am)\\s+(?:now\\s+|just\\s+)?" + verbs(1);
// "Opening YouTube now", "Sure, playing it", "Turning the volume up": a clause that opens with the action. Only
// her action when no verb follows (FINITE): "Turning off unused lights saves energy" is about lights, not her.
const DOING = "^(?:now\\s+)?" + verbs(1);
// "I've opened YouTube", "I just turned it up", "I paused it".
const DONE = "^(?:i've|i have|i just|i)\\s+(?:now\\s+|just\\s+|already\\s+)?" + verbs(2);
// "I'll open YouTube", "I'll play Bluey", "Let me turn it up", "I'm going to put it on".
const WILL = "^(?:i'll|i will|let me|i'm going to|i am going to)\\s+(?:now\\s+|just\\s+|go ahead and\\s+)?" + verbs(0);
// "Done.", "Done, it's on.", "All done!", "That's done.", "You're all set."
const FINISHED = "^(?:all\\s+)?done\\s*[,;:!-]\\s*\\w|^(?:(?:all\\s+)?done|(?:it's|that's|it is|that is)\\s+(?:all\\s+)?done|(?:you're\\s+|you are\\s+)?all set|there you go)\\W*$";
// A verb after the opening gerund makes it the sentence's subject ("Playing chess improves concentration").
const FINITE = "\\b(?:is|are|was|were|be|been|being|has|have|had|can|could|will|would|should|may|might|must|does|do|did|makes?|helps?|saves?|improves?|keeps?|gives?|takes?|means?|seems?|sounds?|feels?|looks?|works?|costs?|uses?|wastes?|reduces?|increases?|gets?|needs?|requires?|matters?|beats?|tends?|becomes?|causes?|lets?|stops?|starts?)\\b";
// The user's turn looked like a request: an imperative near the start (after her name or a greeting), or a polite ask.
// Request verbs beyond the action table: going somewhere on the TV, or finding something to watch.
const REQUEST_EXTRA = ['go', 'watch', 'find', 'search'];
// Built from the same verb table as the claims (base forms), so a claim verb is always a request verb too.
const REQUEST_VERBS = '(?:' + [...VERBS, ...NAV_VERBS, ...PARTICLE_VERBS, ...SETTING_VERBS].map(v => v[0]).concat(REQUEST_EXTRA).join('|') + ')';
const REQUEST = "^\\W*(?:[\\w']+\\W+){0,2}?" + REQUEST_VERBS + "\\b|\\b(?:can|could|would|will) you\\b|\\bplease\\b|\\b(?:i want|i'd like|i would like|let's)\\b";
// Before the first verb, these mark the gerund as her action, not a subject ("Opening YouTube on the TV so you can…").
const HERE = "\\b(?:now|right away|for you|on (?:the |your )?(?:[\\w']+ )?(?:tv|telly|screen))\\b";
// A negation in the claim itself ("I haven't opened", "I'm not opening") makes it honest; one elsewhere in
// the sentence ("I'm opening Don't Look Up", "…, but I can't start the video") does not.
const NEGATED = "\\b(?:can't|cannot|can not|couldn't|could not|unable|not able|didn't|did not|don't|do not|won't|wasn't|isn't|haven't|not)\\b";
// What an action acts on. A claim counts only when the action's object (in its own clause) is one of these, a known
// Sofa tile or app name, or just "it/that/this" when the verb only ever acts on a device (INHERENT) or the request
// named such a target. So "let me show you an example", "I'll start with the weather", "I've added a twist to the
// story" and "sending you a hug" are never claims. Kept identical in unmute-service/action_claims.py.
const TARGET_WORDS = [
    'tv', 'telly', 'television', 'screen', 'youtube', 'netflix', 'iplayer', 'disney', 'prime video', 'spotify', 'plex',
    'film', 'movie', 'show', 'episode', 'series', 'programme', 'program', 'video', 'cartoon', 'song', 'track', 'music',
    'playlist', 'album', 'radio', 'podcast', 'channel', 'match', 'football',
    'light', 'lamp', 'heating', 'thermostat', 'temperature', 'volume', 'sound', 'speaker', 'subtitle', 'caption',
    'background', 'theme', 'setting', 'brightness', 'camera', 'timer', 'alarm', 'reminder', 'list',
    'home screen', 'main menu',
    'message', 'email', 'text', 'phone', 'booking', 'table', 'recording'
];
const TARGET = "\\b(?:" + TARGET_WORDS.join('|') + ")s?\\b";
// Verbs that only ever act on a device or what it plays, so "Pausing it now" or "Muting." needs no named target.
const INHERENT = ['pause', 'resume', 'mute', 'unmute', 'skip', 'turn', 'switch', 'switch to', 'go back', 'go home', 'head back', 'head home', 'return', 'take you back', 'take me back', 'navigate'];
// An object that is only a pronoun (or nothing) with filler: "it", "that up for you", "it now".
const FILLER = "it|that|this|them|yourself|myself|the|now|just|right away|for you|again|back|please|then|up|down|on|off";
const PRONOUN_ONLY = "^(?:\\W*(?:" + FILLER + ")\\b)*\\W*$";
// Navigation words that are ordinary words elsewhere ("stretches for your back", "bread at home", "the sofa"): a target
// only when they are the whole object or request, apart from filler and "to" ("go home", "return to Sofa", "open Sofa").
const NAV_WORDS = ['home', 'back', 'sofa'];
const NAV_ONLY = "^(?=[\\s\\S]*\\b(?:" + NAV_WORDS.join('|') + ")\\b)(?:\\W*(?:" + NAV_WORDS.join('|') + "|to|" + FILLER + ")\\b)*\\W*$";
// Where a clause can start inside a sentence: after a comma, semicolon or colon, or before but / and / so / then.
const CLAUSE_SOURCE = "[,;:]\\s*|\\s(?=(?:but|and|so|then)\\s)";
/** Every form of the given verbs, longest first, so "switching to" wins over "switching". */
const forms = table => table.flatMap(v => v).sort((a, b) => b.length - a.length);
const ALL_VERBS = [...VERBS, ...NAV_VERBS, ...PARTICLE_VERBS, ...SETTING_VERBS];
// The action verb in a claim clause (whose object follows it), and the device-only verbs among them.
const VERB_WORD = "\\b(?:" + forms(ALL_VERBS).join('|') + ")\\b";
const INHERENT_WORD = "^(?:" + forms(ALL_VERBS.filter(v => INHERENT.includes(v[0]))).join('|') + ")$";
// A verb in the request (any action-table form, or a request-only verb such as "watch"), whose object decides
// whether the request is actionable.
const REQUEST_VERB_WORD = "\\b(?:" + [...forms(ALL_VERBS), ...REQUEST_EXTRA].join('|') + ")\\b";
// A home device said to be in a state ("The lounge lights are back on.", "They're off now.", "The heating's on."): a claim
// only when the request asked to change such a device (DEVICE_REQUEST), so "The heating is on." answering a question is not one,
// but the same words after "turn the heating on" with no confirmed change are (production: a refused change, then
// "The lounge lights are back on."). "aren't on", "are already off", "were off" and "on a timer" never match.
const DEVICE = "(?:light|lamp|heating|heater|radiator|fan|plug|socket|blind|curtain)";
// The request asks for a device change, not a prohibition ("Don't turn the lights off"), its status or history ("Did you turn the lights off?", "Are the lights on?"): a device and "turn / switch / put ... on|off" or "lights (back) on".
const DEVICE_REQUEST = "^(?!.*\\b(?:don't|dont|do not|never|not|no need to)\\b)(?!\\W*(?:[\\w']+\\W+){0,2}?(?:did|didn't|have|haven't|has|hasn't|had|are|aren't|is|isn't|were|was|wasn't|do|does|doesn't|why|what|when|which|how|who|where)\\b)(?=.*\\b" + DEVICE + "s?\\b)(?=.*(?:\\b(?:turn|switch|put|flick|shut)\\b.*\\b(?:on|off)\\b|\\b" + DEVICE + "s?\\s+(?:back\\s+)?(?:on|off)\\b))";
const STATE_REST = "(?:now\\s+|back\\s+|all\\s+|both\\s+|switched\\s+|turned\\s+)*(?:on|off)\\b(?!\\s+(?:a|an|the|your|my|at|by|for|until|from|and off|already)\\b)";
// No conditional, check, negation or hedge in front ("If the lights are on, ...", "Check whether the lamp is off",
// "Not all the lights are on.", "I doubt the lights are on."): those are not claims.
const NOT_STATE_WORD = "(?!(?:if|when|whenever|whether|once|unless|until|while|because|check|see|make sure|in case|not|no|none|never|neither|nor|i|i'm|i'd|i've|we|you|doubt|maybe|perhaps|probably|possibly|might|may|think|hope|guess|unsure|sure|seems?|looks?|hopefully|apparently)\\b)";
const STATE = "^(?:(?:the|your|all(?: of)?(?: the)?|both(?: of)?(?: the)?)\\s+)?(?:" + NOT_STATE_WORD + "[\\w'-]+\\s+){0,3}?" + DEVICE + "(?:s?\\s+(?:is|are|has been|have been)\\s+|'s\\s+)" + STATE_REST
    + "|^(?:they're|they are|they have been|it's|it is|it has been|both are|all are|both of them are|all of them are)\\s+" + STATE_REST;
const PATTERNS = { BARE_LEAD, REQUEST_VERB_WORD, LEAD, DOING_I, DOING, DONE, WILL, FINISHED, FINITE, HERE, NEGATED, REQUEST, CLAUSE: CLAUSE_SOURCE, TARGET, PRONOUN_ONLY, NAV_ONLY, VERB_WORD, INHERENT_WORD, STATE, DEVICE_REQUEST, NOT_STATE_WORD };
const CLAIMS = [DOING_I, DONE, WILL].map(source => new RegExp(source, 'i')), FINISHED_RE = new RegExp(FINISHED, 'i');
const REQUEST_VERB_WORD_RE = new RegExp(REQUEST_VERB_WORD, 'gi');
const TARGET_RE = new RegExp(TARGET, 'i'), PRONOUN_ONLY_RE = new RegExp(PRONOUN_ONLY, 'i'), NAV_ONLY_RE = new RegExp(NAV_ONLY, 'i'), VERB_WORD_RE = new RegExp(VERB_WORD, 'i'), INHERENT_WORD_RE = new RegExp(INHERENT_WORD, 'i');
const STATE_RE = new RegExp(STATE, 'i'), DEVICE_REQUEST_RE = new RegExp(DEVICE_REQUEST, 'i');
const DOING_RE = new RegExp(DOING, 'i'), FINITE_RE = new RegExp(FINITE, 'i'), HERE_RE = new RegExp(HERE, 'i'), LEAD_RE = new RegExp(LEAD, 'i'), NEGATED_RE = new RegExp(NEGATED, 'i'), REQUEST_RE = new RegExp(REQUEST, 'i');

// Spoken when a claim was not true. The first when a tool could have done it, the second when none could.
const NOT_DONE = "Sorry, I didn't manage to do that, so nothing has changed.";
const CANT_YET = "I can't do that from here yet.";

const straight = text => String(text ?? '').replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ').trim();

const CLAUSE = new RegExp(CLAUSE_SOURCE, 'gi');

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The text names something an action can act on: a target word, or one of the known tile or app names. */
function namesTarget(text, names = []) {
    if (TARGET_RE.test(text)) return true;
    const lower = text.toLowerCase();
    return names.some(name => typeof name === 'string' && name.trim().length > 1 && new RegExp(`(?:^|\\W)${escape(name.trim().toLowerCase())}(?:\\W|$)`).test(lower));
}

/** The claim in this clause acts on an actionable target (see TARGET_WORDS). */
function actsOnTarget(clause, { request = '', names = [] } = {}) {
    const verb = clause.match(VERB_WORD_RE);
    if (!verb) return false;
    const object = clause.slice(verb.index + verb[0].length);
    if (namesTarget(object, names) || NAV_ONLY_RE.test(object)) return true;
    if (!PRONOUN_ONLY_RE.test(object)) return false;
    return INHERENT_WORD_RE.test(verb[0]) || Boolean(request && namesTarget(straight(request), names));
}

/** From one clause start to the end of the sentence: a claim made there, not negated in itself, on a target. */
function restClaims(rest, context) {
    rest = rest.replace(/^\s*(?:(?:but|and|so|then)\s+)?/i, '').replace(LEAD_RE, '');
    // The clause alone, for the action's object: "Opening YouTube" in "Opening YouTube, so you can watch".
    const boundary = [...rest.matchAll(CLAUSE)].find(m => m.index > 0);
    const clause = boundary ? rest.slice(0, boundary.index) : rest;
    const finished = rest.match(FINISHED_RE);
    if (finished) return !NEGATED_RE.test(finished[0]);
    if (STATE_RE.test(rest) && DEVICE_REQUEST_RE.test(straight(context?.request))) return true;
    const claimed = CLAIMS.map(re => rest.match(re)).find(Boolean);
    if (claimed) return !NEGATED_RE.test(claimed[0]) && actsOnTarget(clause, context);
    const doing = rest.match(DOING_RE);
    if (!doing || NEGATED_RE.test(doing[0])) return false;
    const after = rest.slice(doing[0].length), verb = after.match(FINITE_RE);
    // No verb after it, or "now" / "for you" / "on the TV" before the first one: her action, not a subject.
    return (!verb || HERE_RE.test(after.slice(0, verb.index))) && actsOnTarget(clause, context);
}

/** One sentence claims an action in any of its clauses (questions never do). context: { request, names }. */
function sentenceClaims(sentence, context) {
    const s = straight(sentence);
    if (!s || /\?\s*["')]*$/.test(s)) return false;
    const starts = [0, ...[...s.matchAll(CLAUSE)].map(m => m.index + m[0].length)];
    return starts.some(start => restClaims(s.slice(start), context));
}

/** A reply that says an action is happening or done (any sentence). context: the request's words and known
 * tile or app names ({ request, names }), which let "Opening it" count when the request named a target. */
const claimsAction = (text, context) => straight(text).split(/(?<=[.!?])\s+/).some(sentence => sentenceClaims(sentence, context));
// Tools that change something (as in unmute-service/thinking.py WRITE_TOOLS, less play_media, which only hands
// off and never plays), and the result statuses that confirm the change happened.
const WRITE_TOOLS = ['control_home_device', 'play_music', 'control_music', 'request_media'];
const CONFIRMED = ['confirmed', 'requested'];
/** A tool result that confirms a change: a write tool (by its bare or prefixed name) whose status says it happened. */
function confirmedChange(name, out) {
    if (!WRITE_TOOLS.includes(String(name ?? '').split('.').pop())) return false;
    let result = out;
    if (typeof result === 'string') { try { result = JSON.parse(result); } catch { return false; } }
    if (!result || typeof result !== 'object') return false;
    return CONFIRMED.includes(result.status) || (result.status === 'mixed' && Array.isArray(result.results) && result.results.some(r => r?.outcome === 'confirmed'));
}
/** The names a lookup returned ({ results | tiles | items: [{ name | title }] }), as known targets for claimsAction. */
function foundNames(out) {
    let result = out;
    if (typeof result === 'string') { try { result = JSON.parse(result); } catch { return []; } }
    if (!result || typeof result !== 'object') return [];
    return ['results', 'tiles', 'items'].flatMap(key => Array.isArray(result[key]) ? result[key] : []).flatMap(item => [item?.name, item?.title]).filter(name => typeof name === 'string').slice(0, 50);
}
/** A bare target or navigation word is an elliptical command: "YouTube please", "More music please", "Nodie, home".
 * Loose: up to two words may come before a target, as the request pattern allows ("Hey nerdy, YouTube please").
 * Strict (no verb or "please" said): only a greeting, her name and a request opener may ("Nodie, back to the home
 * screen"), so "Nodie, I love Netflix" is not one. A navigation word ("home", "back", "Sofa") is an ordinary word
 * elsewhere, so it is always strict: never "Describe your home please". */
function bareRequest(said, names = [], strict = false) {
    const target = strict ? said.replace(ADDRESS_PREFIX_RE, '') : said;
    let bare = target.replace(new RegExp(TARGET, 'gi'), ' ');
    for (const name of names) if (typeof name === 'string' && name.trim().length > 1) bare = bare.replace(new RegExp(`(?:^|\\W)${escape(name.trim())}(?=\\W|$)`, 'gi'), ' ');
    if (bare !== target && (strict ? [0] : [0, 1, 2]).some(n => PRONOUN_ONLY_RE.test(bare.replace(new RegExp(`^\\W*(?:[\\w']+\\W+){${n}}`), '')))) return true;
    return NAV_ONLY_RE.test(said.replace(ADDRESS_PREFIX_RE, ''));
}
/** An action verb in the request acts on a target: a target word or known name, or a pronoun (or nothing) after a
 * device-only verb ("pause it", "mute yourself"). "Tell me a story", "give me an example" and "can you explain" never do. */
function actionableRequest(said, names = []) {
    if (bareRequest(said, names)) return true;
    return [...said.matchAll(REQUEST_VERB_WORD_RE)].some(verb => {
        const rest = said.slice(verb.index + verb[0].length), boundary = [...rest.matchAll(CLAUSE)].find(m => m.index > 0);
        const object = boundary ? rest.slice(0, boundary.index) : rest;
        return namesTarget(object, names) || NAV_ONLY_RE.test(object) || (PRONOUN_ONLY_RE.test(object) && INHERENT_WORD_RE.test(verb[0]));
    });
}
/** The user's words were an actionable request: only then is a claim in the reply checked, so no reply to a
 * story, an example or an explanation is ever replaced. names: known tile or app names, as for claimsAction. */
// A leading greeting and her name ("Hey Nod.ie, ...") come off first, with the shared name list, so they don't use up
// the verb's word allowance. Addressed by name, a bare target or navigation word needs no verb: "Nodie, home".
const looksLikeRequest = (text, names = []) => {
    const said = straight(text), addressed = addressRest(said), rest = addressed ?? said;
    return (REQUEST_RE.test(rest) && actionableRequest(rest, names)) || (addressed !== null && bareRequest(rest, names, true));
};

module.exports = { VERBS, NAV_VERBS, PARTICLE_VERBS, SETTING_VERBS, TARGET_WORDS, NAV_WORDS, INHERENT, claimsAction, sentenceClaims, looksLikeRequest, confirmedChange, foundNames, NOT_DONE, CANT_YET, PATTERNS };
