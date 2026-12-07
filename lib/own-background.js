/**
 * Nodie's own look by voice: her Theme (Standard, Christmas, Automatic) and a theme's background option
 * (the Christmas background: Snowy night, Falling snow, Snowy evening by the tree). Both lists come from
 * lib/themes.js and nothing here is hard-coded to them. Changes are saved through the same settings path as
 * the Settings page (validateSettingsPatch in main), so they persist and Settings shows them.
 *
 * lib/sofa-screen.js decides whose background a request means (hers or Sofa Launcher's) and calls run() here.
 */
const themes = require('./themes');

const AUTOMATIC = themes.AUTOMATIC, DEFAULT = themes.DEFAULT;
const words = s => String(s).toLowerCase().replace(/['’]s\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
const lower = name => name.charAt(0).toLowerCase() + name.slice(1);
const listNames = (names, joiner = 'or') => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} ${joiner} ${names.at(-1)}`;

// Spoken words for a theme value: its id and name, plus a few everyday words (only for themes that exist).
const THEME_WORDS = { [DEFAULT]: ['normal', 'usual', 'plain', 'default', 'regular', 'ordinary'], christmas: ['christmassy', 'christmasy', 'xmas', 'festive'], [AUTOMATIC]: ['auto', 'seasonal'] };
function themeValue(spoken) {
    const said = words(spoken).join(' ');
    if (!said) return null;
    for (const id of themes.CHOICES) {
        const name = id === AUTOMATIC ? 'automatic' : themes.byId(id).name.toLowerCase();
        if (said === id || said === name || (THEME_WORDS[id] || []).includes(said)) return id;
    }
    return null;
}
const themeName = id => id === AUTOMATIC ? 'Automatic' : themes.byId(id)?.name || id;
const THEME_SPOKEN = () => [...new Set(themes.CHOICES.flatMap(id => [id, id === AUTOMATIC ? 'automatic' : themes.byId(id).name.toLowerCase(), ...(THEME_WORDS[id] || [])]))].map(w => w.replace(/[^a-z0-9 ]/g, '')).join('|');

/**
 * A theme request from an addressed request (already lower-case, name and politeness removed):
 * "switch to your standard theme", "change your theme to automatic", "Christmas theme", "make yourself Christmassy".
 * Returns { kind: 'theme', value } or null.
 */
function parseTheme(r) {
    const value = `(${THEME_SPOKEN()})`;
    const festive = r.match(/^(?:make yourself|go|get|look) (?:all |a bit |more |look )?(christmassy|christmasy|festive|ready for christmas)$/);
    if (festive) return themes.byId('christmas') ? { kind: 'theme', value: 'christmas' } : null;
    const m = r.match(new RegExp(`^(?:change|set|switch|swap|turn|put|make) (?:the |your )?(?:theme|look) (?:to|into|back to|over to) (?:the |your |a |an )?${value}(?: one| theme| look)?$`))
        || r.match(new RegExp(`^(?:(?:switch|change|go|turn|get)(?: back)? (?:to|into) |use |put on |put |have |go with |wear |try )?(?:the |your |a |an )?${value} (?:theme|look)(?: on| back)?$`));
    const id = m && themeValue(m[1]);
    return id ? { kind: 'theme', value: id } : null;
}

/** Her background choices, from every theme option called "background" in lib/themes.js. */
function ownChoices() {
    return themes.options().filter(option => option.id === 'background').flatMap(option => option.choices.map(choice => ({ id: choice.id, name: choice.name, key: option.key, theme: option.theme })));
}
const OWN_STOP = new Set(['the', 'a', 'an', 'my', 'your', 'one', 'please', 'background', 'backdrop', 'wallpaper', 'picture', 'image', 'some', 'with', 'by']);
const OWN_SYNONYMS = [
    [/^(?:snow|snowy|night|snowy night|hills|outdoors|outside|cottage)$/, 'snow'],
    [/^(?:flakes|snowflakes|falling snow|snowfall|snow falling|just snow|just the snow)$/, 'flakes'],
    [/^(?:scene|christmas scene|tree|christmas tree|evening|snowy evening|indoors|inside|room|fireside)$/, 'scene']
];
/**
 * Resolve spoken words against her background choices. Words naming the theme itself ("Christmas") are
 * not needed: "your Christmas background" with nothing else returns { themeOnly } (turn that theme on).
 * Returns { choice } | { themeOnly: themeId } | { none: true }.
 */
function resolveOwn(target, choices = ownChoices()) {
    const themeWords = new Set(choices.flatMap(c => [c.theme, ...words(themes.byId(c.theme)?.name || ''), ...(THEME_WORDS[c.theme] || [])]));
    const all = words(target).filter(w => !OWN_STOP.has(w));
    const key = all.filter(w => !themeWords.has(w));
    if (!all.length) return { none: true };
    if (!key.length) {
        const theme = choices.find(c => all.some(w => w === c.theme || (THEME_WORDS[c.theme] || []).includes(w)))?.theme;
        return theme ? { themeOnly: theme } : { none: true };
    }
    const phrase = key.join(' '), full = all.join(' ');
    const exact = choices.find(c => c.id === phrase || words(c.name).filter(w => !OWN_STOP.has(w)).join(' ') === phrase || words(c.name).join(' ') === full);
    if (exact) return { choice: exact };
    for (const [pattern, id] of OWN_SYNONYMS) {
        const hit = (pattern.test(phrase) || pattern.test(full)) && choices.find(c => c.id === id);
        if (hit) return { choice: hit };
    }
    const contains = choices.filter(c => key.every(w => words(c.name).includes(w)));
    return contains.length === 1 ? { choice: contains[0] } : { none: true };
}

const NOTES = { set: 'I changed my own background or theme.', current: 'I said which of my own backgrounds is showing.', list: 'I read out my own backgrounds.', other: 'I answered a request about my own background.' };

class OwnBackground {
    /**
     * settings(): the current config (THEME, theme options). save(patch): saves a settings patch through the
     * same validation and store as the Settings page (resolves, or throws). now: for Automatic's season.
     */
    constructor({ settings, save, here = () => null, logger, now = () => new Date() } = {}) { Object.assign(this, { settings, save, hereNow: here, logger, now }); }
    /** Is she on screen (true), away or hidden (false), or unknown (null)? */
    async here() { const value = await this.hereNow(); return typeof value === 'boolean' ? value : null; }
    state() {
        const config = this.settings() || {};
        const choice = themes.choiceOf(config), values = themes.optionValues(config);
        return { choice, showing: themes.resolve(choice, this.now()), values };
    }
    /** Does this spoken target name one of hers (a background or a theme-only "Christmas")? */
    knows(target) { const match = resolveOwn(target); return Boolean(match.choice || match.themeOnly); }
    async apply(patch, say, stage) {
        try { await this.save(patch); }
        catch { this.logger?.write('warn', 'own.background-failed', { code: 'save-failed', stage }); return { status: 'error', say: "I couldn't change my look just now.", note: NOTES.other }; }
        this.logger?.write('info', 'own.background', { stage });
        return { status: 'done', say, note: NOTES.set };
    }
    /** Run a background request (from parseBackground or parseTheme) on her own look. */
    async run(request) {
        const { choice, showing, values } = this.state();
        const choices = ownChoices();
        const backdropOf = theme => choices.find(c => c.theme === theme && c.id === values[c.key]);
        if (request.kind === 'theme') {
            const id = request.value;
            if (choice === id) return { status: 'ok', say: `My ${themeName(id)} theme is already on.`, note: NOTES.current };
            const shown = themes.resolve(id, this.now()), backdrop = backdropOf(shown);
            const say = id === AUTOMATIC ? `Automatic theme on, so it's ${themeName(shown)} for now.` : backdrop ? `${themeName(id)} theme on, with the ${lower(backdrop.name)}.` : `${themeName(id)} theme on.`;
            return this.apply({ THEME: id }, say, 'theme');
        }
        if (request.kind === 'current') {
            const backdrop = backdropOf(showing);
            return { status: 'ok', say: backdrop ? `I'm on my ${themeName(showing)} theme, with the ${lower(backdrop.name)}.` : `I'm on my ${themeName(showing)} theme.`, note: NOTES.current };
        }
        if (request.kind === 'list') {
            if (!choices.length) return { status: 'ok', say: `I only have my themes: ${listNames(themes.CHOICES.map(themeName), 'and')}.`, note: NOTES.list };
            const title = themes.options().find(o => o.id === 'background')?.title || 'background';
            return { status: 'ok', say: `My ${lower(title)}s are ${listNames(choices.map(c => c.name), 'and')}.`, note: NOTES.list };
        }
        let picked;
        if (request.kind === 'next') {
            const theme = choices.some(c => c.theme === showing) ? showing : choices[0]?.theme;
            const list = choices.filter(c => c.theme === theme);
            if (!list.length) return { status: 'ok', say: 'I only have the one background.', note: NOTES.current };
            const at = showing === theme ? list.findIndex(c => c.id === values[c.key]) : -1;
            picked = list[(at + 1) % list.length];
        } else {
            const match = resolveOwn(request.target, choices);
            if (match.themeOnly) {
                if (showing === match.themeOnly) return { status: 'ok', say: `My ${themeName(showing)} theme is already on.`, note: NOTES.current };
                const backdrop = backdropOf(match.themeOnly);
                return this.apply({ THEME: match.themeOnly }, `${themeName(match.themeOnly)} theme on${backdrop ? `, with the ${lower(backdrop.name)}` : ''}.`, 'theme');
            }
            if (!match.choice) return { status: 'not-found', say: `I don't have a background called that. Try ${listNames(choices.map(c => c.name))}.`, note: NOTES.other };
            picked = match.choice;
        }
        // The background only shows with its theme: switch the theme on too, and say so.
        if (showing !== picked.theme) return this.apply({ THEME: picked.theme, [picked.key]: picked.id }, `${themeName(picked.theme)} theme on, with the ${lower(picked.name)}.`, 'set');
        return this.apply({ [picked.key]: picked.id }, `${picked.name} it is.`, 'set');
    }
}

module.exports = { OwnBackground, parseTheme, resolveOwn, ownChoices, themeValue, NOTES };
