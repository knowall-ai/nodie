/**
 * A woken turn's other readings for Home Assistant's own matcher (lib/home-assist.js). The wake phrase can reach here
 * misheard ("Hey, no dear, turn off the lights in the lounge"); Assist would not match that, so the same words are
 * also tried with the misheard phrase dropped. Assist's preview decides which reading matches; nothing here parses a
 * command any more (the hand-written parser was replaced by Assist).
 *
 * The wake phrase ends at the first comma or full stop when it has one, else at her name or a known soundalike
 * (modules/name-variants.js), else it is one or two words (a name is never longer) or only the greeting; then every
 * reading is offered and Assist must agree on them. A question word, negation,
 * pronoun, article or verb is never dropped: "Hey Nodie, who switched the lights off" stays a question.
 */
const { NAME_SOURCE, SOUNDALIKE_SOURCE } = require('../modules/name-variants');
const { prohibits } = require('./thinking');

// Her name or a soundalike at the start of what follows the greeting, with what separates it.
const KNOWN_LEAD = new RegExp(`^(?:${NAME_SOURCE}|${SOUNDALIKE_SOURCE})\\b[\\s,.!-]*`, 'i');
/**
 * A negation anywhere in the words: such a turn is never a home command (lib/home-assist.js sends it to the model).
 * Fail-closed, so it reads the raw words loosely: every run of anything but letters and digits (any apostrophe glyph,
 * modifier letters such as U+02B9 included, a hyphen, a full stop, a non-breaking space or a line break) is one gap,
 * so "don't", "don′t", "don t", "don-t", "dont", "do n't", "Do. Not." and "no need, to" all count. Bare "no" is left out
 * ("Hey, no dear, ..." is a heard form of her name, and "no, turn them on" is a correction), and so is bare "stop" ("stop
 * the blind" is a command); "stop" before an -ing word ("stop turning the lights off") counts.
 */
const negationWords = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{N}]+/gu, ' ').trim();
const NEGATION = /\b(?:not|never|nobody|no (?:need|one|way)|under no circumstances|cannot|avoid(?:ing)?|stop (?:turning|switching|opening|closing|changing|setting|dimming|brightening|putting|making|doing|raising|lowering|moving|locking|unlocking)|(?:do|does|did|must|wo|need|sha|ca|should|could|would) ?n ?t)\b/;
const negated = text => NEGATION.test(negationWords(text));
/**
 * A wake lead that is a refusal, a negation or a "no thanks" rather than a misheard name ("Hey isn't, …", "Hey no more, …",
 * "Hey nothing, …", "Hey nope, …"): broader than NEGATION, as it reads only the words a wake phrase could have been. Bare
 * "no" stays out: "Hey, no dear, …" is a heard form of her name.
 */
const NEGATIVE_LEAD = /^(?:[a-z]+n t|[a-z]+ n t|dont|doesnt|didnt|wont|cant|mustnt|neednt|shant|shouldnt|couldnt|wouldnt|isnt|arent|wasnt|werent|hasnt|havent|hadnt|aint|oughtnt|mightnt|darent|no (?:more|thanks|thank you|longer|no|need|one|way)|thank you|thanks|nothing|none|neither|nor|never ?mind|nope|nah|nowt|not|never|nobody|cannot|avoid)\b/;
const negativeLead = text => NEGATIVE_LEAD.test(negationWords(text));
/** The words as heard on a wake turn start (after any greeting) with a negative lead. */
const negativeWake = heard => typeof heard === 'string' && negativeLead(heard.replace(/^\W*(?:(?:hey|hi|ok|okay)\b[\s,.!-]*)?/i, ''));

// Words a misheard wake phrase never contains.
const LEAD_STOP = /^(?:the|a|an|all|my|our|your|this|that|these|those|some|who|whom|whose|what|which|when|where|why|how|is|are|was|were|am|be|been|do|does|did|don't|dont|doesn't|didn't|not|never|stop|won't|can't|cannot|couldn't|shouldn't|wouldn't|isn't|aren't|wasn't|weren't|can|could|would|will|should|shall|may|might|must|have|has|had|i|i'm|i've|we|you|he|she|they|it|me|us|them|turn|turned|turning|switch|switched|switching|put|left|leave|keep|kept|lights?|lamps?|fans?)$/i;

/** The readings of a woken utterance without its (misheard) wake phrase, best first; [] when there is none. */
function wakeLeads(text) {
    if (typeof text !== 'string' || text.length > 200) return [];
    const greeting = text.replace(/[‘’ʼ]/g, "'").match(/^\W*(?:hey|hi|ok|okay)\b[\s,.!-]*(.*)$/i);
    if (!greeting) return [];
    const after = greeting[1], marked = after.match(/^((?:[a-z'-]+(?:\.[a-z'-]+)*\s+){0,2}[a-z'-]+(?:\.[a-z'-]+)*)\s*[,.!]\s+(.+)$/i);
    const tokens = after.split(/\s+/).filter(Boolean), known = after.match(KNOWN_LEAD);
    // Her name (or a known soundalike) ends the lead even before a later comma: "Hey Nodie kitchen, lights off" keeps
    // its kitchen.
    const leads = known ? [[known[0].trim().split(/\s+/), after.slice(known[0].length)]]
        : marked ? [[marked[1].split(/\s+/), marked[2]]]
        : [2, 1, 0].filter(n => n < tokens.length).map(n => [tokens.slice(0, n), tokens.slice(n).join(' ')]);
    const out = [];
    for (const [dropped, rest] of leads) {
        if (negated(dropped.join(' ')) || negativeLead(dropped.join(' ')) || dropped.some(word => LEAD_STOP.test(word.replace(/[^a-z']/gi, '')))) continue;
        // A lone "no" (or "nope", "nah") is an answer, not a misheard name; "no dear" (a heard form of her name) is.
        if (dropped.length === 1 && /^(?:no|nope|nah)$/i.test(dropped[0].replace(/[^a-z]/gi, ''))) continue;
        // Never a reading that would be a prohibition ("Hey, no dear, don't turn ...").
        if (!rest.trim() || prohibits(rest) || negated(rest)) return [];
        out.push(rest.trim());
    }
    return out;
}

/** The woken utterance's lead is her name or a known soundalike ("Hey Nodie, lights off", "naughty, lights off"), not an unknown word. */
function nameLed(text) {
    if (typeof text !== 'string') return false;
    return KNOWN_LEAD.test(withoutGreeting(text));
}
const withoutGreeting = text => text.replace(/[‘’ʼ]/g, "'").replace(/^\W*(?:(?:hey|hi|ok|okay)\b[\s,.!-]*)?/i, '').trim();
const plain = text => text.replace(/[‘’ʼ]/g, "'").toLowerCase().replace(/[^a-z0-9']+/g, ' ').trim();
/**
 * What Assist is asked on a woken turn. The voice service drops a misheard wake phrase by sound before anything else
 * runs (lib/voice-service.js stripWoken), and that can take a real word ("Hey north, lights off" became "lights off").
 * When the words it dropped were not her name or a known soundalike, Assist gets the words as heard ("north, lights
 * off") and the stripped command only as another reading, so a room-less reading never takes this TV's room.
 * Returns { text, leads, nameLed, dropped }: dropped is true when the voice service dropped a word that is not her name,
 * and then no reading of this turn may take this TV's room (lib/home-assist.js).
 */
/**
 * A prohibition anywhere a misheard lead could hide it: the words themselves, or the words after their first one to three
 * ("north, don't turn the lights off", "Nadia, never turn the lounge lights off"). Such a turn is never a home command.
 */
function prohibited(text) {
    if (typeof text !== 'string') return false;
    const tokens = text.replace(/[‘’ʼ]/g, "'").trim().split(/\s+/).filter(Boolean);
    for (let n = 0; n <= Math.min(3, tokens.length - 1); n++) if (prohibits(tokens.slice(n).join(' '))) return true;
    return false;
}
function wakeReading(text, heard) {
    if (typeof heard !== 'string' || !heard.trim()) return { text, leads: [], nameLed: false, dropped: false };
    const named = nameLed(heard), leads = wakeLeads(heard);
    const rest = withoutGreeting(heard), restPlain = plain(rest), textPlain = plain(text);
    if (named || !textPlain || restPlain === textPlain || !restPlain.endsWith(` ${textPlain}`)) return { text, leads, nameLed: named, dropped: false };
    return { text: rest, leads: leads.includes(text) || prohibited(text) ? leads : [...leads, text], nameLed: false, dropped: true };
}

module.exports = { wakeLeads, nameLed, wakeReading, prohibited, negated, negativeWake };
