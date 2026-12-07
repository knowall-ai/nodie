/**
 * How speech-to-text hears "Nod.ie": the one list every JavaScript name check uses
 * (lib/sofa-screen.js, modules/spoken-controls.js, modules/enrolment-flow.js, lib/watch-history.js).
 * The Python adapters' lists (#121) should adopt these values too.
 *
 * NAMES are spellings that are not ordinary English words, so they count anywhere a name is expected.
 * SOUNDALIKES are real words (Kyutai often hears "naughty", "nerdy", "node e"). They count only at
 * the very start of an utterance and only when a request word follows, so "naughty dog" or
 * "no doubt" is never taken as her name.
 */
const NAMES = ['nod.ie', 'nodie', 'nodey', 'nody', 'noddy', 'nodi', 'no dee', 'notey', 'noty', 'notie', 'nodia', 'knowdy'];
const SOUNDALIKES = ['naughty', 'nerdy', 'node e', 'no d'];
// Words that open a request to her: a soundalike followed by one of these is taken as her name.
const REQUEST_WORDS = ['open', 'put', 'play', 'show', 'go', 'take', 'bring', 'search', 'find', 'look', 'switch', 'turn', 'close', 'exit', 'leave', 'stop', 'start', 'pause', 'resume', 'watch', 'mute', 'unmute', 'minimise', 'minimize', 'maximise', 'maximize', 'hide', 'make', 'enter', 'learn', 'remember', 'what', "what's", 'whats', 'which', 'who', 'how', 'can', 'could', 'would', 'will', 'please', 'tell', 'cast', 'back', 'home', 'yes', 'yeah'];

const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[ -]?');
const alternation = list => list.map(escape).join('|');
/** Regex source matching one of her names (not the soundalikes), for embedding in other patterns. */
const NAME_SOURCE = `(?:${alternation(NAMES)})`;
const GREETING = '(?:(?:hey|hi|okay|ok)[ ,]+)?';
const SEPARATOR = '[ ,:;!.-]*';
/**
 * Matches an utterance that opens by addressing her; group 1 is the rest. A soundalike needs a request
 * word next (kept in group 1).
 */
const ADDRESS = new RegExp(`^${GREETING}(?:${NAME_SOURCE}\\b${SEPARATOR}|(?:${alternation(SOUNDALIKES)})\\b${SEPARATOR}(?=(?:${REQUEST_WORDS.map(escape).join('|')})\\b))(.+)$`, 'i');
/** Single words that are her name (for word lists, such as refusing "Nodie" as a person's name). */
const NAME_WORDS = NAMES.filter(name => !/[ .]/.test(name));

const addressRest = text => { const match = typeof text === 'string' ? text.trim().match(ADDRESS) : null; return match ? match[1] : null; };
const isAddressed = text => addressRest(text) !== null;

const NodieName = { NAMES, SOUNDALIKES, REQUEST_WORDS, NAME_SOURCE, NAME_WORDS, ADDRESS, addressRest, isAddressed };
if (typeof module !== 'undefined') module.exports = NodieName;
if (typeof window !== 'undefined') window.NodieName = NodieName;
