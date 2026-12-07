/**
 * "Nodie, open your settings" / "Nodie settings" / "close your settings" / "open Sofa's settings":
 * a whole-utterance request for her own Settings panel (or Sofa Launcher's, which she cannot open).
 * Shared by her window's spoken controls (modules/spoken-controls.js) and main (lib/own-settings.js,
 * through SofaScreen.voiceCommand for Sofa's mic and wake word).
 *
 * parse(text, { addressed }) → { action: 'open' | 'close', owner: 'own' | 'sofa' } or null.
 * Her name must open the utterance unless addressed (Sofa's push-to-talk button, or her wake word).
 * Quotes, negation, conditional, reported and explanatory speech never count, as for the other commands.
 */
const SettingsNames = (typeof window !== 'undefined' && window.NodieName) || require('./name-variants');
const NAME = SettingsNames.NAME_SOURCE;
const OPEN = '(?:open(?: up)?|show(?: me)?|bring up|pull up|go to|go into|take me to|launch|display|get up|let me see)';
const CLOSE = '(?:close|exit|hide|dismiss|leave|shut|get out of|go out of|come out of|get rid of)';
// Sofa Launcher and how speech-to-text tends to hear it; "the TV's settings" is Sofa's too.
const SOFA = "(?:(?:the )?(?:sofa(?: launcher)?|safe launcher|so far launcher|launcher|tv|telly)(?:'?s)?)";
const MINE = `(?:the|your(?: own)?|${NAME}(?:'?s)?)`;
const NOUN = '(?:settings?|preferences)(?: (?:page|panel|menu|screen|window))?';
const REQUEST = new RegExp(`^(?:(${OPEN}|${CLOSE}) )?(?:${MINE} )?(?:(${SOFA}) )?${NOUN}$`);

function parse(text, { addressed = false } = {}) {
    if (typeof text !== 'string' || text.length > 200 || /["“”]/.test(text)) return null;
    const rest = SettingsNames.addressRest(text);
    if (rest === null && !addressed) return null;
    let r = (rest ?? text.trim()).toLowerCase().replace(/[.!?]+$/g, '').replace(/[,;:]/g, ' ').replace(/\s+/g, ' ').trim();
    if (/\b(?:if|when|unless|whether|said|says|say|means?|meaning|phrase|command|explain|imagine|how|why|what|where|later|tomorrow)\b/.test(r)) return null;
    for (let i = 0; i < 2; i++) r = r.replace(/^(?:(?:can|could|would|will) you(?: please)?|please|i want to|i'd like to|i want you to|let's|lets)\s+/, '').replace(/\s+(?:please|for me|now|thanks|thank you)$/, '').trim();
    if (/^(?:don'?t|do not|never|not|no)\b/.test(r)) return null;
    const match = r.match(REQUEST);
    if (!match) return null;
    const verb = match[1] || '';
    return { action: new RegExp(`^${CLOSE}$`).test(verb) ? 'close' : 'open', owner: match[2] ? 'sofa' : 'own' };
}

const SettingsRequest = { parse };
if (typeof module !== 'undefined') module.exports = SettingsRequest;
if (typeof window !== 'undefined') window.SettingsRequest = SettingsRequest;
