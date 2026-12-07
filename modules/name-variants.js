/**
 * How speech-to-text hears "Nod.ie": the one name list for every JavaScript name check
 * (lib/sofa-screen.js, modules/spoken-controls.js, modules/enrolment-flow.js, lib/watch-history.js and
 * #121's audio gate, lib/audio-gate.js). unmute-service/audio_gate.py keeps a copy; a unit test checks
 * that it is identical.
 *
 * Only spellings that are not ordinary English words are her name. Real-word soundalikes Kyutai sometimes
 * produces ("naughty", "nerdy", "no d") are deliberately NOT accepted for commands: they would let TV
 * dialogue, or someone scolding a child or the dog ("Naughty, go home!"), change the screen or mute her.
 * The audio gate may still let such a turn through to the model, which answers it normally.
 *
 * SOUNDALIKE_PATTERNS: real words and near-words heard for her name on the TV ("Hey Navy, remember ...",
 * "Naughty, what's on?"). They address her only at the very start of an utterance (after an optional
 * hey/hi/ok) and only when a command or question follows (lib/audio-gate.js soundalikeAddressed;
 * audio_gate.py SOUNDALIKE keeps a copy), never mid-sentence. The wake word strips the same list
 * from a woken request (lib/voice-service.js WAKE_PREFIX). Deterministic screen commands (ADDRESS)
 * still need a real name: the screen-intent model judges soundalikes instead.
 */
// Regex fragments, case-insensitive, matched as whole words.
const NAME_PATTERNS = ['nod[.\\-_ ]?ie', 'nodey', 'nodee', 'nody', 'noddy', 'noddie', 'nodi', 'no[ -]dee', 'nordie', 'nordy', 'notey', 'noty', 'notie', 'nodia', 'knowdy', 'nogi', 'nadie'];
// Real-word soundalikes: her name only at the very start, followed by a command or question (see above).
// "node e" comes before "nod[ -]?e", which would otherwise take only "node" and leave the "e" (lib/voice-service.js).
const SOUNDALIKE_PATTERNS = ['node[ -]e', 'navy', 'naughty', 'nadia', 'nerdy', 'nodding', 'nod[ -]?e', 'no[ -]?d(?:ee|y)?', 'knotty', 'notty', 'nottie'];
const SOUNDALIKE_SOURCE = `(?:${SOUNDALIKE_PATTERNS.join('|')})`;
// Not ordinary phrases, but only plausible as her name at the very start ("Node E, open YouTube").
const START_PATTERNS = ['node[ -]e'];
/** Regex source matching one of her names, for embedding in other patterns. */
const NAME_SOURCE = `(?:${NAME_PATTERNS.join('|')})`;
const GREETING = '(?:(?:hey|hi|okay|ok)[ ,]+)?';
const SEPARATOR = '[ ,:;!.-]*';
/** Matches an utterance that opens by addressing her; group 1 is the rest. */
const ADDRESS = new RegExp(`^${GREETING}(?:${NAME_SOURCE}|${START_PATTERNS.join('|')})\\b${SEPARATOR}(.+)$`, 'i');
/** Single words that are her name (word lists, such as refusing "Nodie" as a person's name). */
const NAME_WORDS = ['nodie', 'nodey', 'nodee', 'nody', 'noddy', 'noddie', 'nodi', 'nordie', 'nordy', 'notey', 'noty', 'notie', 'nodia', 'knowdy', 'nogi', 'nadie'];

const addressRest = text => { const match = typeof text === 'string' ? text.trim().match(ADDRESS) : null; return match ? match[1] : null; };
const isAddressed = text => addressRest(text) !== null;

const NodieName = { NAME_PATTERNS, START_PATTERNS, SOUNDALIKE_PATTERNS, SOUNDALIKE_SOURCE, NAME_SOURCE, NAME_WORDS, ADDRESS, addressRest, isAddressed };
if (typeof module !== 'undefined') module.exports = NodieName;
if (typeof window !== 'undefined') window.NodieName = NodieName;
