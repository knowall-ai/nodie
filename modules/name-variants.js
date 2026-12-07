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
 */
// Regex fragments, case-insensitive, matched as whole words.
const NAME_PATTERNS = ['nod[.\\-_ ]?ie', 'nodey', 'nodee', 'nody', 'noddy', 'noddie', 'nodi', 'no[ -]dee', 'nordie', 'nordy', 'notey', 'noty', 'notie', 'nodia', 'knowdy'];
// Not ordinary phrases, but only plausible as her name at the very start ("Node E, open YouTube").
const START_PATTERNS = ['node[ -]e'];
/** Regex source matching one of her names, for embedding in other patterns. */
const NAME_SOURCE = `(?:${NAME_PATTERNS.join('|')})`;
const GREETING = '(?:(?:hey|hi|okay|ok)[ ,]+)?';
const SEPARATOR = '[ ,:;!.-]*';
/** Matches an utterance that opens by addressing her; group 1 is the rest. */
const ADDRESS = new RegExp(`^${GREETING}(?:${NAME_SOURCE}|${START_PATTERNS.join('|')})\\b${SEPARATOR}(.+)$`, 'i');
/** Single words that are her name (word lists, such as refusing "Nodie" as a person's name). */
const NAME_WORDS = ['nodie', 'nodey', 'nodee', 'nody', 'noddy', 'noddie', 'nodi', 'nordie', 'nordy', 'notey', 'noty', 'notie', 'nodia', 'knowdy'];

const addressRest = text => { const match = typeof text === 'string' ? text.trim().match(ADDRESS) : null; return match ? match[1] : null; };
const isAddressed = text => addressRest(text) !== null;

const NodieName = { NAME_PATTERNS, START_PATTERNS, NAME_SOURCE, NAME_WORDS, ADDRESS, addressRest, isAddressed };
if (typeof module !== 'undefined') module.exports = NodieName;
if (typeof window !== 'undefined') window.NodieName = NodieName;
