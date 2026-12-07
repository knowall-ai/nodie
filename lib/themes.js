/**
 * Nodie's themes: how she looks, chosen in Settings → Appearance → Theme.
 *
 * A theme is data here, a stylesheet in themes/ and pictures in assets/<id>/. Its fields:
 *   id, name       stored value and the name in Settings
 *   stylesheet     loaded only while the theme shows (body[data-theme="<id>"] scopes its rules)
 *   season         optional [from, to] as 'MM-DD' (inclusive, local date; may wrap the new year):
 *                  Automatic picks the theme during it
 *   headwear       optional picture worn above the face (and its contact shadow), with its box
 *                  in % of the face: it follows her head during idle motion (modules/theme-manager.js)
 *   assets         other pictures the stylesheet uses (served in web mode with the rest)
 *   particles      optional number of snowflakes falling on the full screen (modules/snowfall.js;
 *                  still under reduced motion)
 *   options        optional choices shown under Theme only for this theme. Each is a stored setting
 *                  (key, alias), set on <body> as data-theme-<id>="<value>" for the stylesheet.
 * Standard is Nodie's usual look. Adding a theme: add an entry, its stylesheet and pictures.
 */
(function (root) {
    const THEMES = [
        { id: 'standard', name: 'Standard' },
        {
            id: 'christmas', name: 'Christmas', stylesheet: 'themes/christmas.css', season: ['12-01', '12-31'],
            headwear: { image: 'assets/christmas/hat.webp', shadow: 'assets/christmas/hat-shadow.webp', box: { left: 6.6, top: -36, width: 90.8, height: 89.8 } },
            assets: ['assets/christmas/night.webp', 'assets/christmas/evening.jpg'],
            particles: 48,
            options: [{
                id: 'background', key: 'CHRISTMAS_BACKDROP', alias: 'christmasBackdrop', title: 'Christmas background',
                description: 'Behind Nodie when she fills the screen.', default: 'snow',
                // 'snow' is the outdoor scene with snow falling over it; plain falling snow is 'flakes'.
                choices: [{ id: 'snow', name: 'Snowy night' }, { id: 'flakes', name: 'Falling snow' }, { id: 'scene', name: 'Snowy evening by the tree' }]
            }]
        }
    ];
    const AUTOMATIC = 'automatic';
    const DEFAULT = 'standard';
    // The Theme setting: every theme, then Automatic (which picks a seasonal theme by date).
    const CHOICES = [...THEMES.map(theme => theme.id), AUTOMATIC];
    // Settings saved before themes: the Christmas look's Off / On / Automatic.
    const LEGACY = { key: 'CHRISTMAS_MODE', alias: 'christmasMode', values: { off: 'standard', on: 'christmas', auto: AUTOMATIC } };

    const byId = id => THEMES.find(theme => theme.id === id);
    /** Every file the themes use: stylesheets and pictures (lib/web-server.js serves these). */
    const files = () => THEMES.flatMap(theme => [theme.stylesheet, theme.headwear?.image, theme.headwear?.shadow, ...(theme.assets || [])]).filter(Boolean);
    const options = () => THEMES.flatMap(theme => (theme.options || []).map(option => ({ ...option, theme: theme.id })));

    /** Is the local date inside a season ('MM-DD' to 'MM-DD', inclusive; a season may wrap the new year)? */
    function inSeason([from, to], now = new Date()) {
        const day = (now.getMonth() + 1) * 100 + now.getDate();
        const [start, end] = [from, to].map(value => Number(value.replace('-', '')));
        return start <= end ? day >= start && day <= end : day >= start || day <= end;
    }

    /** The theme showing for a Theme setting: Automatic picks the first theme in season, else Standard. */
    function resolve(choice, now = new Date()) {
        if (choice === AUTOMATIC) return THEMES.find(theme => theme.season && inSeason(theme.season, now))?.id || DEFAULT;
        return byId(choice) ? choice : DEFAULT;
    }

    /** The stored Theme setting, reading the older Christmas setting when no theme has been saved yet. */
    function choiceOf(config = {}) {
        if (CHOICES.includes(config.THEME)) return config.THEME;
        return LEGACY.values[config[LEGACY.key]] || DEFAULT;
    }

    /** The value of each theme option, falling back to its default. */
    function optionValues(config = {}) {
        return Object.fromEntries(options().map(option => [option.key, option.choices.some(choice => choice.id === config[option.key]) ? config[option.key] : option.default]));
    }

    /** One-time move of the older Christmas setting in a store (electron-store: get/set/has/delete). */
    function migrateStore(store) {
        if (!store.has(LEGACY.alias)) return false;
        if (!store.has('theme')) store.set('theme', LEGACY.values[store.get(LEGACY.alias)] || DEFAULT);
        store.delete(LEGACY.alias);
        return true;
    }

    /**
     * The options Settings shows under Theme: those of the theme that shows for this choice (so
     * Christmas's under Automatic only in December). Aliases, as the settings form names them.
     */
    function optionsShown(choice, now = new Date()) {
        const id = resolve(choice, now);
        return options().filter(option => option.theme === id).map(option => option.alias);
    }

    /** Beside Appearance in the TV section list: the theme's name, marked when Automatic chose it. */
    function label(choice, now = new Date()) {
        const id = resolve(choice, now);
        if (id === DEFAULT) return '';
        return choice === AUTOMATIC ? `${byId(id).name} (auto)` : byId(id).name;
    }

    /** Milliseconds to the next local midnight, when Automatic may switch (capped at an hour, so a clock change or sleep is caught). */
    function nextCheck(now = new Date()) {
        const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1);
        return Math.max(1000, Math.min(3600000, midnight - now));
    }

    const api = { files, THEMES, AUTOMATIC, DEFAULT, CHOICES, LEGACY, byId, options, inSeason, resolve, choiceOf, optionValues, optionsShown, migrateStore, label, nextCheck };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (root) root.NodieThemes = api;
})(typeof window !== 'undefined' ? window : globalThis);
