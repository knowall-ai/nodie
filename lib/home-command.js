/**
 * What a woken turn may hand to Home Assistant's own matcher (lib/home-assist.js). The wake phrase can reach here
 * misheard. Only her name and its known misheard forms are ever dropped from the front of a woken turn; any other lead
 * ("Hey mum, …", "Hey wait, …", "Hey isn't, …") is not guessed at: the turn goes to the model, never previewed or sent.
 * The list of words that are not her name can never be complete, so the check is an allowlist, not a blocklist.
 */
const { NAME_SOURCE, SOUNDALIKE_SOURCE } = require('../modules/name-variants');

/**
 * A negation anywhere in the words: such a turn is never a home command (lib/home-assist.js sends it to the model).
 * Fail-closed, so it reads the raw words loosely: every run of anything but letters and digits (any apostrophe glyph,
 * modifier letters such as U+02B9 included, a hyphen, a full stop, a non-breaking space or a line break) is one gap,
 * so "don't", "don′t", "don t", "don-t", "dont", "do n't", "Do. Not." and "no need, to" all count. Bare "no" is left out
 * ("Hey, no dear, ..." is a heard form of her name, and "no, turn them on" is a correction), and so is bare "stop" ("stop
 * the blind" is a command); "stop" before an -ing word ("stop turning the lights off") counts, except a room word
 * ("stop ceiling fan", "stop living room blind").
 */
const negationWords = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{N}]+/gu, ' ').trim();
const NEGATION = /\b(?:not|never|nobody|no (?:need|one|way)|under no circumstances|cannot|avoid(?:ing)?|stop (?!(?:living|dining|ceiling|landing|sitting|drawing)\b)\w+ing|(?:do|does|did|must|wo|need|sha|ca|should|could|would) ?n ?t)\b/;
const negated = text => NEGATION.test(negationWords(text));
/**
 * A wake lead that is a refusal, a negation or a "no thanks" rather than a misheard name ("Hey isn't, …", "Hey no more, …",
 * "Hey nothing, …", "Hey nope, …"): broader than NEGATION, as it reads only the words a wake phrase could have been. Bare
 * "no" stays out: "Hey, no dear, …" is a heard form of her name.
 */
const NEGATIVE_LEAD = /^(?:[a-z]+n t|[a-z]+ n t|dont|doesnt|didnt|wont|cant|mustnt|neednt|shant|shouldnt|couldnt|wouldnt|isnt|arent|wasnt|werent|hasnt|havent|hadnt|aint|oughtnt|mightnt|darent|no (?:more|thanks|thank you|longer|no|need|one|way)|thanks|thank you|nothing|none|neither|nor|never ?mind|nope|nah|nowt|not|never|nobody|cannot|avoid)\b/;
const negativeLead = text => NEGATIVE_LEAD.test(negationWords(text));

// Her name, a known soundalike (the shared list) or another heard form of it ("no dear", "no dee"), with what follows it.
const NAME_LEAD = new RegExp(`^(?:${NAME_SOURCE}|${SOUNDALIKE_SOURCE}|no[ -]?dear|no[ -]?dee|nodi|nody|nadia|nerdy|naughty|knotty)\\b[\\s,.!?:;-]*`, 'i');
const withoutGreeting = text => String(text).replace(/^\W*(?:(?:hey|hi|ok|okay)\b[\s,.!-]*)?/i, '').trim();
const plain = text => negationWords(text);
// One to three words marked off by punctuation at the start: a lead ("mum, …", "oh well, …").
const MARKED_LEAD = /^[^\s,.!?;:]+(?:\s+[^\s,.!?;:]+){0,2}\s*[,.!?;:]\s+\S/;

/** The woken utterance's lead is her name or a known misheard form of it ("Hey Nodie, lights off", "Hey, no dear, …"). */
function nameLed(text) {
    return typeof text === 'string' && NAME_LEAD.test(withoutGreeting(text));
}

/**
 * Why a woken turn may not go to Home Assistant, or null when it may. heard: the words as heard, wake phrase and all;
 * text: what is left after the voice service dropped the wake phrase (lib/voice-service.js stripWoken).
 *   - 'negated-lead': a negation or refusal in the first three words after the greeting, or in the first three words
 *     after her name ("Hey oh nothing, …", "Hey okay no thanks, …", "Hey no dear, no thanks, …", "Hey Nodie, thanks,
 *     lights off"). Only a trailing "thanks" or "thank you" that ends the utterance after the command ("lights off
 *     thanks") is not a refusal;
 *   - 'unknown-lead': a lead that is not her name, marked off by punctuation ("Hey mum, …"), or words the voice service
 *     dropped by sound that are not her name ("Hey north lights off" heard as "lights off").
 */
function wakeRefusal(text, heard) {
    if (typeof heard !== 'string' || !heard.trim()) return null;
    const rest = withoutGreeting(heard);
    const name = rest.match(NAME_LEAD);
    // The first three words as spoken (a contraction is one word however its apostrophe was written), after the greeting
    // and again after her name, so her name's own words ("no dear") never use up the window.
    for (const part of [rest, name ? rest.slice(name[0].length) : null]) {
        if (part === null) continue;
        const first = negationWords(part.split(/\s+/).slice(0, 3).join(' ')).split(' ').filter(Boolean);
        const all = negationWords(part).split(' ').filter(Boolean);
        for (let i = 0; i < first.length; i++) {
            const tail = first.slice(i).join(' ');
            // A trailing courtesy: "thanks" or "thank you" after the command words, ending the utterance.
            if (i > 0 && first.length === all.length && /^(?:thanks|thank you)$/.test(tail)) continue;
            if (negated(tail) || negativeLead(tail)) return 'negated-lead';
        }
    }
    if (name) return null;
    if (MARKED_LEAD.test(rest)) return 'unknown-lead';
    if (plain(rest) !== plain(String(text ?? ''))) return 'unknown-lead';
    return null;
}

/** The words open with "thanks" or "thank you": not a trailing courtesy ("thanks, lights off", "thank you, no", "thanks"). */
const leadingThanks = text => /^(?:thanks|thank you)\b/.test(negationWords(text));

/** What Assist is asked on a woken turn: the words left after her name, never another reading. */
function wakeReading(text, heard) {
    const rest = typeof heard === 'string' ? withoutGreeting(heard) : '', name = rest.match(NAME_LEAD);
    const after = name ? rest.slice(name[0].length).trim() : '';
    return { text: after || text, nameLed: !!name };
}

module.exports = { nameLed, wakeReading, wakeRefusal, negated, leadingThanks };
