/**
 * Sofa watch history (Sofa 0.9.13): what was watched recently, and putting one back on.
 *
 * Protocol (the only place it lives; SofaScreen sends these over the control socket):
 *   {"v":1,"cmd":"recent","appId"?,"limit"?:1-20}  -> {"ok":true,"items":[{id,appId,appName,title,at,resume}]}
 *       newest first; at = ISO last-seen time; resume = "exact" (reopened exactly) | "search" (Sofa
 *       searches the app for the title). Read-only and exempt from Sofa's rate limit.
 *       History off -> {"ok":false,"error":"invalid","message":"Watch history is off"}.
 *   {"v":1,"cmd":"resume","id"} -> {"ok":true} | unknown_item | failed | invalid ("Can't reopen that").
 *   Older Sofa -> {"ok":false,"error":"invalid","message":"Unknown command"}.
 * Ids are opaque and stable while the item is in the list. Sofa never sends URLs; titles come from
 * apps and web pages, so they are untrusted labels: cleaned, shortened and only ever spoken.
 * Nothing here is logged or written to disk; the last spoken list is kept in memory for 2 minutes.
 */
const RECENT_LIMIT = 20, SPOKEN_MAX = 3, REMEMBER_MS = 120000, TITLE_MAX = 60, MAX_ITEMS = 50;
const PERIODS = ['today', 'last_night', 'yesterday', 'this_week'];
const RESUME_MODES = ['exact', 'search'];
// Control, zero-width, line-separator and bidi-override characters.
const HIDDEN = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff]+', 'g');
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---- Protocol -----------------------------------------------------------------------------------
const recentRequest = (appId) => ({ v: 1, cmd: 'recent', ...(appId ? { appId } : {}), limit: RECENT_LIMIT });
const resumeRequest = id => ({ v: 1, cmd: 'resume', id });
/** Exact Sofa refusals specific to history; the message is only compared, never repeated. */
function historyError(cmd, reply) {
    if (reply.error !== 'invalid' || typeof reply.message !== 'string') return null;
    if (/^Watch history is off\.?$/.test(reply.message)) return 'history-off';
    if (cmd === 'resume' && /^Can['’]t reopen that\.?$/.test(reply.message)) return 'cant-reopen';
    return null;
}
/** Spoken form of an untrusted title: printable, no links or markup, at most ~60 characters. */
function spokenTitle(value) {
    if (typeof value !== 'string' || value.length > 2000) return '';
    let t = value.normalize('NFC').replace(HIDDEN, ' ')
        // Links, narrowly, so titles like "Re:Zero", "AC/DC", "50/50", "E.T." or "Mrs.Doubtfire" survive:
        // scheme://..., a few dangerous bare schemes, www., a host followed by a path, or a bare host whose
        // labels are all 2+ characters and whose last label is lowercase or a common TLD.
        .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, ' ')
        .replace(/\b(?:javascript|data|file|vbscript|mailto):\S*/gi, ' ')
        .replace(/\bwww\.\S*/gi, ' ')
        .replace(/(?<![\p{L}\p{N}.])[\p{L}\p{N}-]{2,}(?:\.[\p{L}\p{N}-]{2,})+\/\S*/gu, ' ')
        .replace(/(?<![\p{L}\p{N}.])[\p{L}\p{N}-]{2,}(?:\.[\p{L}\p{N}-]{2,})*\.(\p{L}{2,})(?![\p{L}\p{N}-]|\.[\p{L}\p{N}])/gu, (host, tld) => tld === tld.toLowerCase() || TLDS.has(tld.toLowerCase()) ? ' ' : host)
        // No markup, and no ? or ! so a title can never turn Nod.ie's line into a question.
        .replace(/[<>{}[\]\\|`*_#~^=?!¿¡？！]+/g, ' ')
        // Paths: a token starting with / or holding two or more slashes ("AC/DC" and "50/50" stay).
        .replace(/(?<!\S)\/\S*|\S*\/\S*\/\S*/g, ' ')
        .replace(/\s+/g, ' ').trim()
        .replace(/\s*[-–—|]\s*(?:YouTube|Netflix|Prime Video)$/i, '').trim();
    if (t.length > TITLE_MAX) { const cut = t.slice(0, TITLE_MAX + 1); const space = cut.lastIndexOf(' '); t = (space > 30 ? cut.slice(0, space) : cut.slice(0, TITLE_MAX)).replace(/[\s,.:;!?'"(–—-]+$/, ''); }
    return /[\p{L}\p{N}]/u.test(t) ? t : '';
}
const TLDS = new Set(['com', 'net', 'org', 'io', 'co', 'uk', 'tv', 'be', 'me', 'ly', 'gg', 'app', 'dev', 'xyz', 'info', 'biz', 'ru', 'de', 'fr', 'cn', 'us', 'ca', 'au', 'in', 'nl', 'eu', 'top', 'site', 'online', 'link', 'click', 'live', 'do', 'to', 'cc', 'ai', 'gov', 'edu']);
const cleanText = (v, max = 100) => typeof v === 'string' && v.length <= max ? v.replace(HIDDEN, ' ').replace(/\s+/g, ' ').trim() : '';
/** Validate a recent reply. Malformed rows are dropped (never spoken or resumed); a malformed envelope is a bad reply. */
function validateRecent(reply) {
    if (!Array.isArray(reply.items) || reply.items.length > MAX_ITEMS) return null;
    return reply.items.flatMap(item => {
        if (!isObject(item)) return [];
        // The id is sent back verbatim, so it must already be clean: no hidden characters, at most 200.
        if (typeof item.id !== 'string' || !item.id || item.id.length > 200 || new RegExp(HIDDEN.source).test(item.id)) return [];
        const appId = cleanText(item.appId), appName = cleanText(item.appName) || appId;
        const at = typeof item.at === 'string' && ISO_TIME.test(item.at) ? Date.parse(item.at) : NaN;
        if (!appId || !Number.isFinite(at)) return [];
        return [{ id: item.id, appId, appName: appName.slice(0, 40), title: spokenTitle(item.title), at, resume: RESUME_MODES.includes(item.resume) ? item.resume : 'search' }];
    });
}

// ---- Time ---------------------------------------------------------------------------------------
const dayStart = (now, back = 0) => { const n = new Date(now); return new Date(n.getFullYear(), n.getMonth(), n.getDate() - back).getTime(); };
const hour = (start, h) => { const d = new Date(start); d.setHours(h); return d.getTime(); };
function inPeriod(at, period, now) {
    const today = dayStart(now), yesterday = dayStart(now, 1);
    if (period === 'today') return at >= today;
    if (period === 'yesterday') return at >= yesterday && at < today;
    if (period === 'last_night') return at >= hour(yesterday, 18) && at < hour(today, 5);
    if (period === 'this_week') return at >= dayStart(now, 6);
    return true;
}
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** Rough spoken time: "just now", "earlier today", "last night", "yesterday", "on Monday", "a while ago". */
function when(at, now) {
    const today = dayStart(now), yesterday = dayStart(now, 1), h = new Date(at).getHours();
    if (now - at < 15 * 60000) return 'just now';
    if (at >= today) return h < 5 && new Date(now).getHours() >= 5 ? 'last night' : 'earlier today';
    if (at >= yesterday) return h >= 18 ? 'last night' : 'yesterday';
    if (at >= dayStart(now, 6)) return `on ${WEEKDAYS[new Date(at).getDay()]}`;
    return 'a while ago';
}
const PERIOD_WORDS = { today: 'today', last_night: 'last night', yesterday: 'yesterday', this_week: 'this week' };

// ---- Spoken lines -------------------------------------------------------------------------------
const and = parts => parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
const or = parts => parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} or ${parts.at(-1)}`;
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
const titleOf = item => item.title || 'an untitled one';
/** "Earlier today on YouTube: X, Y and Z." — at most three short titles with app and rough time. */
function answerLine(items, now) {
    const parts = items.slice(0, SPOKEN_MAX).map(i => ({ t: titleOf(i), app: i.appName, w: when(i.at, now) }));
    const sameApp = parts.every(p => p.app === parts[0].app), sameWhen = parts.every(p => p.w === parts[0].w);
    if (sameApp && sameWhen) return `${cap(parts[0].w)} on ${parts[0].app}: ${and(parts.map(p => p.t))}.`;
    if (sameApp) return `On ${parts[0].app}: ${and(parts.map(p => `${p.t} ${p.w}`))}.`;
    if (sameWhen) return `${cap(parts[0].w)}: ${and(parts.map(p => `${p.t} on ${p.app}`))}.`;
    return `Recently: ${and(parts.map(p => `${p.t} on ${p.app} ${p.w}`))}.`;
}
const emptyLine = (appName, period) => (appName || period) ? `I can't see anything${appName ? ` on ${appName}` : ''}${period ? ` ${PERIOD_WORDS[period]}` : ''} in the watch history.` : "There's nothing in the watch history yet.";
// What Nod.ie keeps in conversation history instead of the spoken line: never a title, so titles
// stay out of the model's later turns, the saved conversation file and "previous question" checks.
const NOTES = {
    recent: n => `I read out ${n === 1 ? 'one recent title' : `${n} recent titles`} from Sofa's watch history.`,
    which: 'Which one from the watch history did you mean?',
    confirm: 'Should I put that one from the watch history back on?',
    resumed: 'I put that one from the watch history back on.'
};
const whichLine = items => `Which one: ${or(items.map(titleOf))}?`;
const confirmLine = item => `Put ${titleOf(item)} back on?`;
/** exact: the same video reopens; search: Sofa searches the app for the title. */
function resumeLine(item) {
    if (item.resume === 'exact') return `Putting ${titleOf(item)} back on.`;
    if (!item.title) return `Finding that on ${item.appName}.`;
    return item.appId === 'youtube' ? `Searching ${item.appName} for ${item.title}.` : `Finding ${item.title} on ${item.appName}.`;
}

// ---- Which one ----------------------------------------------------------------------------------
const ORDINALS = { first: 1, '1st': 1, one: 1, '1': 1, second: 2, '2nd': 2, two: 2, '2': 2, third: 3, '3rd': 3, three: 3, '3': 3 };
const LAST = /^(?:the )?(?:very )?(?:last|latest|previous|most recent|newest)(?: (?:thing|video|one|show|film|movie|episode|programme|program|clip))?(?: (?:i|we|they)(?: was| were|'d| had)? (?:watching|watched|had on|was watching))?$/;
const WHAT_WAS = /^(?:what|whatever)(?: (?:i|we|they)) (?:was|were) (?:watching|on)$/;
/**
 * A reference to a history item: { last: true } | { that: true } | { index: n } | { about: 'words' }.
 * about: words from the title, in the user's own words. Returns null for an empty reference.
 */
function parseWhich(value) {
    const s = String(value ?? '').toLowerCase().replace(/[.!?,]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s) return null;
    if (LAST.test(s) || WHAT_WAS.test(s)) return { last: true };
    if (/^(?:that|it|this)(?: one| video| show| thing)?$/.test(s)) return { that: true };
    const ord = s.match(/^(?:the )?(?:number )?(first|second|third|1st|2nd|3rd|one|two|three|[123])(?: (?:one|video|thing|show|film|episode|clip))?$/);
    if (ord && (ord[0].includes(' ') || !['one', 'two', 'three'].includes(ord[1]))) return { index: ORDINALS[ord[1]] };
    const about = s.replace(/^(?:the )?(?:one|video|show|film|thing|episode|clip|programme)s? (?:about|with|called|named) /, '').replace(/^the /, '');
    return about ? { about } : null;
}

const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'on', 'at', 'for', 'with', 'about', 'from', 'one', 'video', 'videos', 'show', 'film', 'movie', 'episode', 'clip', 'thing', 'that', 'this', 'it', 'is', 'was', 'were', 'i', 'we', 'my', 'our', 'me', 'us', 'watching', 'watched', 'again', 'back', 'please', 'youtube', 'netflix', 'prime']);
// Too common on their own to pick a video by.
const COMMON = new Set(['new', 'best', 'top', 'how', 'what', 'why', 'when', 'official', 'live', 'full', 'part', 'music', 'song', 'trailer', 'kids', 'funny', 'game', 'games', 'day', 'time', 'world', 'first', 'last', 'good', 'great', 'video', 'episode', 'season', 'series', 'channel', 'today']);
const keys = text => (String(text).toLocaleLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+/gu) || []).filter(w => !STOP.has(w));
const wordMatch = (w, title) => title.some(t => t === w || (w.length >= 4 && t.length >= 4 && (t.startsWith(w) || w.startsWith(t)) && Math.min(t.length, w.length) / Math.max(t.length, w.length) >= 0.6));
/**
 * Strict-ish title match: every key word must match when there is one or two; with more, at least
 * two and half of them. A single word must be distinctive (4+ letters, not a common title word).
 * Returns the best-scoring items (several = ambiguous).
 */
function matchTitle(about, items) {
    const k = [...new Set(keys(about))];
    if (!k.length) return [];
    if (k.length === 1 && (k[0].length < 4 || COMMON.has(k[0])) && !/^\d{2,}$/.test(k[0])) return [];
    const scored = items.map(item => {
        const title = keys(item.title);
        const hits = k.filter(w => wordMatch(w, title)).length;
        const ok = k.length <= 2 ? hits === k.length : hits >= 2 && hits * 2 >= k.length;
        return { item, score: ok ? hits / k.length + hits : 0 };
    }).filter(x => x.score > 0);
    if (!scored.length) return [];
    const best = Math.max(...scored.map(x => x.score));
    return scored.filter(x => x.score === best).map(x => x.item);
}

/**
 * A short answer to "Which one: X or Y?": a distinctive word from exactly one title ("the Minecraft
 * one"), or the app when the candidates are on different apps ("the Netflix one").
 */
function answerMatch(answer, candidates) {
    // Every word that carries meaning must fit the chosen title or its app: "good night everyone" or
    // "what a night" never pick "Minecraft movie night". At least one must be distinctive (or the app).
    const said = keysAll(String(answer).replace(/\byou tube\b/gi, 'youtube')).filter(w => !FILLER.has(w));
    if (!said.length) return [];
    return candidates.filter(item => {
        const app = [...keysAll(item.appName), ...keysAll(item.appId)], title = keysAll(item.title);
        const fits = w => app.includes(w) || wordMatch(w, title);
        return said.every(fits) && said.some(w => app.includes(w) || (w.length >= 3 && !COMMON.has(w)));
    });
}
// Words in a short answer that say nothing about which title: articles, "one", "please", "I mean"...
const FILLER = new Set([...STOP].filter(w => !['youtube', 'netflix', 'prime'].includes(w)).concat(['um', 'uh', 'er', 'erm', 'oh', 'mean', 'just', 'yeah', 'ok', 'okay', 'nod', 'ie', ...require('../modules/name-variants').NAME_WORDS]));
const keysAll = text => String(text).toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

// ---- Unmute-mode transcript parsing --------------------------------------------------------------
const APPS = '(?:you ?tube|netflix|prime(?: video)?|amazon prime|disney(?: plus|\\+)?|(?:bbc )?iplayer|itvx|jellyfin|twitch|plex|apple tv|channel 4|all 4|now tv)';
const PERIOD_RE = /\s+(today|earlier(?: today)?|this (?:morning|afternoon|evening)|last night|yesterday(?: (?:morning|afternoon|evening))?|this week|(?:over )?the (?:last|past) (?:few days|week)|recently|lately|before|earlier on)$/;
const periodOf = p => !p ? undefined : /last night|yesterday evening/.test(p) ? 'last_night' : /yesterday/.test(p) ? 'yesterday' : /week|few days/.test(p) ? 'this_week' : /today|morning|afternoon|evening|earlier/.test(p) ? 'today' : undefined;
const SUBJECT = "(?:i|we|you|they|he|she|the kids|[a-z]+)";
const QUESTIONS = [
    new RegExp(`^what (?:was|were|have|had) ${SUBJECT}(?: been)? watch(?:ing|ed)$`),
    new RegExp(`^what (?:did|have) ${SUBJECT}(?: been)? watch(?:ed|ing)?$`),
    new RegExp(`^what(?: ([a-z0-9+]+(?: [a-z0-9+]+)?))? (?:videos?|shows?|films?|movies?|programmes?|programs?|things?|episodes?|stuff) (?:did|have|was|were|had) ${SUBJECT}(?: been)? watch(?:ed|ing)?$`),
    new RegExp(`^what(?:'s| was| is) (?:the )?(?:last|latest|most recent) (?:thing|video|show|film|movie|one|episode|programme|program)(?: (?:that )?${SUBJECT}(?: was| were|'d| had| have)? watch(?:ed|ing))?$`),
    /^what(?:'s| is) (?:in )?(?:my|our|the) (?:watch(?:ing)?|viewing) history$/,
    // Embedded: "(tell me) what I was watching", "what we watched".
    new RegExp(`^what ${SUBJECT}(?: was| were| have been| had been|'ve been|'d been)? watch(?:ing|ed)$`)
];
/** "what was I watching on YouTube?", "what did we watch on Netflix last night?" → recent; null otherwise. */
function parseHistoryQuestion(request) {
    let r = request.replace(/^(?:(?:can|could|would|will) you(?: please)?(?: tell me| remind me| remember)?|(?:please )?(?:tell|remind) me|do you (?:know|remember)|remind me)\s+/, '');
    let period;
    const p = r.match(PERIOD_RE);
    if (p) { period = periodOf(p[1]); r = r.slice(0, p.index); }
    let target;
    const app = r.match(/\s+(?:on|in) (?:the )?([a-z0-9+]+(?: [a-z0-9+]+){0,2}?)(?: app)?$/);
    if (app) { target = app[1]; r = r.slice(0, app.index); }
    if (!period) { const again = r.match(PERIOD_RE); if (again) { period = periodOf(again[1]); r = r.slice(0, again.index); } }
    for (const re of QUESTIONS) {
        const m = r.match(re);
        if (!m) continue;
        const pre = m[1] && !/^(?:the|any|which|other)$/.test(m[1]) ? m[1].replace(/^(?:the|my|our) /, '') : undefined;
        if (pre && target) return null;
        target ??= pre;
        // "on the telly" / "on TV" names no app.
        if (target && /^(?:tv|telly|television|big screen|screen|sofa)$/.test(target)) target = undefined;
        return { action: 'recent', ...(target ? { target } : {}), ...(period ? { period } : {}) };
    }
    return null;
}

const NOT_ABOUT = /\b(?:if|when|unless|whether|said|says|say|means?|meaning|phrase|command|explain|imagine|how|why|later|tomorrow|tonight)\b/;
/**
 * "put that back on", "open the last video I was watching", "resume the second one",
 * "open the one about X", "carry on watching <title>" → resume; null otherwise.
 * Polite prefixes are already removed; negation, conditionals and reported speech never match.
 */
function parseResume(request) {
    const r = request.replace(/^(?:(?:can|could|would|will) you(?: please)?|please|i want to|i'd like to|let's|lets)\s+/, '').replace(/\s+(?:please|for me|now|thanks|thank you)$/, '');
    if (/^(?:don'?t|do not|never|not|no)\b/.test(r)) return null;
    let ref, title = '';
    const back = r.match(/^(put|stick|pop|bring|get|turn) (.+?) back on$|^(put|stick|pop|bring|get) (.+?) back$/);
    const carry = !back && r.match(/^(?:resume|reopen|re open|continue watching|keep watching|carry on watching|carry on with|go back to watching|finish watching|pick up) (.+)$|^(?:continue|carry on) (?!with\b|watching\b)(.+)$/);
    const general = !back && !carry && r.match(/^(?:open|play|put on|start|load|bring up|show me|show|watch|get|find|go back to) (?:up )?(.+)$/);
    let phrase = (back && (back[2] || back[4])) || (carry && (carry[1] || carry[2])) || (general && general[1]);
    // Broad verbs ("play it", "show me that", "turn it back on") are not history wording on their own.
    const broad = Boolean(general) || Boolean(back && !/^(?:put|stick|pop)$/.test(back[1] || back[3]));
    if (!phrase) return null;
    phrase = phrase.replace(/\s+(?:again|from (?:earlier|before|last night|yesterday)|where (?:i|we) left (?:it|off))$/, '');
    let target;
    const app = phrase.match(new RegExp(`\\s+(?:on|in|from) (?:the )?(${APPS})(?: app)?$`)) || (!carry && phrase.match(/\s+(?:on|in|from) (?:the )?([a-z0-9+]+(?: [a-z0-9+]+)?)(?: app)?$/));
    const rest = app ? phrase.slice(0, app.index) : phrase;
    const which = parseWhich(rest);
    if (!which) return null;
    if (which.about) {
        // Broad verbs ("open", "play") only reach history with "the one about ..."; "resume X" / "carry on watching X" name a title.
        const explicitAbout = /^(?:the )?(?:one|video|show|film|thing|episode|clip|programme)s? (?:about|with|called|named) /.test(rest);
        if (!carry && !explicitAbout) return null;
        title = which.about;
        // A title nobody watched is ordinary conversation ("carry on the story"): it reaches the model.
        ref = { which: title, weak: true };
    } else if (which.last) {
        // "Play the last one" may be a song: with a broad verb, "last" needs history wording.
        if (broad && !/\b(?:watching|watched|had on|videos?)\b/.test(rest)) return null;
        ref = { which: 'last' };
    } else {
        // "that", "it" or "the second one" after a broad verb only counts while a list Nod.ie spoke is
        // in play (2 min); otherwise it reaches the model as before.
        ref = { which: which.that ? 'that' : String(which.index), ...(broad ? { listOnly: true, weak: true } : {}) };
    }
    if (app) target = app[1];
    // Guard words outside the title: conditionals and reported speech are not requests.
    if (NOT_ABOUT.test(title ? r.replace(title, ' ') : r)) return null;
    return { action: 'resume', ...ref, ...(target ? { target } : {}) };
}

module.exports = { NOTES, answerMatch, RECENT_LIMIT, SPOKEN_MAX, REMEMBER_MS, PERIODS, recentRequest, resumeRequest, historyError, validateRecent, spokenTitle, inPeriod, when, answerLine, emptyLine, whichLine, confirmLine, resumeLine, parseWhich, matchTitle, parseHistoryQuestion, parseResume, titleOf };
