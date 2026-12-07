/**
 * Plain home-device commands, handled without the model ("turn the lounge lights off", "lounge lights on",
 * "switch off the lamp in the kitchen", "dim the kitchen lights to 30 percent"). The 9B model often asked
 * "which lights?" instead of calling control_home_device, even though the tool itself reports ambiguity.
 *
 * Only whole, simple commands match: anything else (questions, statements such as "the lights were off
 * yesterday", prohibitions such as "don't turn the lights off") returns null and the turn goes to the model
 * exactly as before. The parse is only a proposal: Home Assistant resolves the devices and the same
 * fail-closed intent check as a model tool call decides whether anything changes.
 */
const { addressRest, NAME_SOURCE, SOUNDALIKE_SOURCE } = require('../modules/name-variants');
const { prohibits } = require('./thinking');

const DEVICE = '(lights?|lamps?|fans?)';
// Words that are not part of a room or device name ("the lights were off", "turn it off").
const NOT_NAME = new Set(['the', 'a', 'an', 'all', 'my', 'your', 'our', 'their', 'his', 'her', 'its', 'this', 'that', 'these', 'those', 'some', 'any', 'every', 'it', 'them', 'they', 'of', 'on', 'off', 'in', 'at', 'to', 'and', 'or', 'not', 'no', 'is', 'are', 'was', 'were', 'be', 'been', 'please', 'just', 'now', 'then', 'again', 'still', 'other', 'another',
    'i', 'we', 'you', 'he', 'she', 'me', 'us', 'leave', 'left', 'keep', 'kept', 'turned', 'switched', 'have', 'has', 'had', 'did', 'do', 'does', 'can', 'should', 'why', 'what', 'who', 'when', 'where', 'how', 'if', 'yesterday', 'today', 'tonight', 'earlier']);
const WORDS = '[a-z]+(?: [a-z]+){0,2}';
const PHRASE = new RegExp(`^(?:(all) )?(?:the )?(?:(${WORDS}) )?${DEVICE}(?: in the (${WORDS}))?$`);
const POLITE = /^(?:(?:can|could|would|will) you (?:please )?|please )/;
const SWITCH = /^(?:turn|switch|put)/;
const FORMS = [
    [new RegExp(`${SWITCH.source} (on|off) (.+)$`), m => ({ state: m[1], phrase: m[2] })],
    // "turn the lights off in the lounge": the room after the state.
    [new RegExp(`${SWITCH.source} (.+) (on|off) in the (${WORDS})$`), m => ({ state: m[2], phrase: `${m[1]} in the ${m[3]}` })],
    [new RegExp(`${SWITCH.source} (.+) (on|off)$`), m => ({ state: m[2], phrase: m[1] })],
    [/^(?:dim|brighten|set) (.+) to (\d{1,3}) ?(?:%|percent|per cent)$/, m => ({ value: Number(m[2]), phrase: m[1] })]
];
// "lounge lights off", "lights off in the lounge": no verb, never a question.
const BARE = /^(.+) (on|off)$/;
const BARE_IN = new RegExp(`^(.+) (on|off) in the (${WORDS})$`);
// Words a misheard wake phrase never contains: dropping them could turn a question, a statement or a prohibition into a
// command ("Hey Nodie, who switched the lights off", "Hey, I left the lights on", "Hey, no dear, don't turn ...").
// Her name or a soundalike at the start of what follows the greeting (modules/name-variants.js), with what separates it.
const KNOWN_LEAD = new RegExp(`^(?:${NAME_SOURCE}|${SOUNDALIKE_SOURCE})\\b[\\s,.!-]*`, 'i');
const LEAD_STOP = /^(?:the|a|an|all|my|our|your|this|that|these|those|some|who|whom|whose|what|which|when|where|why|how|is|are|was|were|am|be|been|do|does|did|don't|dont|doesn't|didn't|not|never|stop|won't|can't|cannot|couldn't|shouldn't|wouldn't|isn't|aren't|wasn't|weren't|can|could|would|will|should|shall|may|might|must|have|has|had|i|i'm|i've|we|you|he|she|they|it|me|us|them|turn|turned|turning|switch|switched|switching|put|left|leave|keep|kept|lights?|lamps?|fans?)$/i;
const nameOK = words => words === undefined || words.split(' ').every(w => !NOT_NAME.has(w));

/**
 * The control_home_device arguments for a plain command, with what to say when it is confirmed, or null.
 * defaultArea: this TV's room (NODIE_ROOM), used when the device is named only by its kind ("lights off").
 * woken: the turn followed her own wake word, so a misheard wake phrase in front of the command may be dropped.
 */
function parseHomeCommand(text, { defaultArea = '', woken = false } = {}) {
    if (typeof text !== 'string' || text.length > 200 || prohibits(text)) return null;
    if (!woken) return parseCommand(text, defaultArea);
    return parseWoken(text, defaultArea) || parseCommand(text, defaultArea);
}
/**
 * A woken turn (her own detector heard the wake phrase) that still starts with a greeting: the words after it are the
 * wake phrase as speech-to-text heard it ("Hey, no dear, ...", "Hey naughty lights on"), never part of the command.
 */
function parseWoken(text, defaultArea) {
    // Drop the greeting and the wake phrase after it, but only when what is left is a whole command on its own.
    const greeting = text.replace(/[‘’ʼ]/g, "'").match(/^\W*(?:hey|hi|ok|okay)\b[\s,.!-]*(.*)$/i);
    if (!greeting) return null;
    const after = greeting[1], marked = after.match(/^((?:[a-z'-]+(?:\.[a-z'-]+)*\s+){0,2}[a-z'-]+(?:\.[a-z'-]+)*)\s*[,.!]\s+(.+)$/i);
    const tokens = after.split(/\s+/).filter(Boolean), known = after.match(KNOWN_LEAD);
    // Its end: a comma or full stop; else her name or a known soundalike ("Hey naughty lounge lights on"); else a misheard
    // name of one or two words (never longer), accepted only when both readings agree (below).
    // Her name (or a known soundalike) ends the lead even before a later comma: "Hey Nodie kitchen, lights off" keeps
    // its kitchen.
    const leads = known ? [[known[0].trim().split(/\s+/), after.slice(known[0].length)]]
        : marked ? [[marked[1].split(/\s+/), marked[2]]]
        : [2, 1].filter(n => n < tokens.length).map(n => [tokens.slice(0, n), tokens.slice(n).join(' ')]);
    const found = [];
    for (const [dropped, rest] of leads) {
        // Never drop a question word, negation, pronoun, article or verb: "Hey Nodie, who switched the lights off" is not a
        // command, and "Hey the kitchen lights off" keeps its kitchen.
        if (dropped.some(word => LEAD_STOP.test(word.replace(/[^a-z']/gi, '')))) continue;
        // A lone "no" (or "nope", "nah") is an answer, not a misheard name: "Hey no, turn off the lights" is not dropped
        // to a command. "no dear" (a heard form of her name) still is.
        if (dropped.length === 1 && /^(?:no|nope|nah)$/i.test(dropped[0].replace(/[^a-z]/gi, ''))) continue;
        if (prohibits(rest)) return null;
        const command = parseCommand(rest, defaultArea);
        // Only her name (or a known soundalike) stands for this room: a dropped lead that is not ("Hey kitchen, lights
        // off") may have been the room, so the TV's own room is never filled in for it; the model decides.
        if (command && !known && defaultArea && JSON.stringify(parseCommand(rest, '')?.args) !== JSON.stringify(command.args)) continue;
        if (command) found.push(command);
    }
    // With no marked boundary, dropping one or two words and not dropping any must agree on the devices ("Hey no dear turn
    // off the lights"):
    // when they do not ("Hey nobody lounge lights off": the lounge, or the default room?) the model decides instead.
    // The words as they are count as a reading too ("Hey kitchen lights off" keeps its kitchen).
    if (!marked && !known) { const whole = parseCommand(text, defaultArea); if (whole) found.push(whole); }
    const same = found.every(c => JSON.stringify(c.args) === JSON.stringify(found[0].args));
    return found.length && same ? found[0] : null;
}
function parseCommand(text, defaultArea) {
    let s = text.replace(/[‘’ʼ]/g, "'");
    s = addressRest(s) ?? s;
    s = s.toLowerCase().replace(/^\W*(?:(?:hey|hi|ok|okay|so|um)\W+)*/, '').replace(/\s+/g, ' ').trim();
    const question = /\?\s*$/.test(s);
    s = s.replace(/[\s.!?]+$/, '').replace(/,? (?:please|thanks|thank you)$/, '').trim();
    const polite = POLITE.test(s);
    s = s.replace(POLITE, '');
    if (question && !polite) return null;
    let parsed = null;
    for (const [form, read] of FORMS) { const m = s.match(form); if (m) { parsed = read(m); break; } }
    if (!parsed && !question) {
        const room = s.match(BARE_IN), bare = s.match(BARE);
        if (room) parsed = { state: room[2], phrase: `${room[1]} in the ${room[3]}` };
        else if (bare) parsed = { state: bare[2], phrase: bare[1] };
    }
    if (!parsed) return null;
    const m = parsed.phrase.match(PHRASE);
    if (!m) return null;
    const [, all, qualifier, device, room] = m;
    if (!nameOK(qualifier) || !nameOK(room)) return null;
    if (parsed.value !== undefined && (!/^(?:light|lamp)/.test(device) || parsed.value > 100)) return null;
    const area = room || (!qualifier && typeof defaultArea === 'string' && defaultArea.trim() ? defaultArea.trim().slice(0, 80) : undefined);
    const plural = /s$/.test(device);
    const target = qualifier ? `${qualifier} ${device}` : device;
    const args = { action: parsed.value !== undefined ? 'set_brightness' : parsed.state === 'on' ? 'turn_on' : 'turn_off', target,
        ...(area ? { area } : {}), ...(parsed.value !== undefined ? { value: parsed.value } : {}),
        // "the lounge lights" means every one of them; a plural with no room at all is left to the ambiguity question.
        ...(all || (plural && (qualifier || area)) ? { all: true } : {}) };
    const named = `${all ? 'all the' : 'the'} ${target}${room ? ` in the ${room}` : ''}`;
    const done = `${named[0].toUpperCase()}${named.slice(1)} ${plural || all ? 'are' : 'is'} ${parsed.value !== undefined ? `at ${parsed.value} percent` : parsed.state}.`;
    return { args, done };
}

const spokenName = value => typeof value === 'string' ? value.replace(/[^\p{L}\p{N} '-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40) : '';
/** "Which one do you mean: Ceiling light, Floor lamp or Reading lamp?" from an ambiguous result (at most three names). */
function whichOne(result) {
    const candidates = Array.isArray(result?.candidates) ? result.candidates : [];
    const names = candidates.map(c => spokenName(c?.name)).filter(Boolean);
    const repeated = new Set(names.filter((n, i) => names.indexOf(n) !== i));
    const labels = [...new Set(candidates.map(c => { const name = spokenName(c?.name), area = spokenName(c?.area); return name && repeated.has(name) && area ? `${name} in the ${area}` : name; }).filter(Boolean))];
    if (!labels.length) return 'Which one do you mean?';
    const shown = labels.slice(0, 3), more = labels.length > 3 || Number(result?.more) > 0;
    const list = more ? `${shown.join(', ')}, or another one` : shown.length > 1 ? `${shown.slice(0, -1).join(', ')} or ${shown.at(-1)}` : shown[0];
    return `Which one do you mean: ${list}?`;
}

module.exports = { parseHomeCommand, whichOne };
