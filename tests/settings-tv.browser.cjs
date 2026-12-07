/**
 * TV Settings in headless Chromium: the real settings.html, CSS and scripts in the side-panel
 * layout, with window.nodie stubbed and the date fixed. Checks that the Christmas background row
 * shows (and is reachable with the remote) only while the Christmas theme shows, that each
 * background saves, that a refused save says why and puts the choice back, that Left goes back
 * like Back, and that Connections (Google account included) is one line per connection that fits
 * the panel, opening one at a time. Not part of `npm test` (it needs a browser):
 *   node tests/settings-tv.browser.cjs [appearance.png] [connections.png]
 * NODIE_TEST_NO_SANDBOX=1 adds --no-sandbox where Chromium's sandbox is unavailable.
 */
const path = require('node:path'), assert = require('node:assert/strict');
const puppeteer = require('puppeteer');
const page = path.join(__dirname, '..', 'settings.html');
const [shot, connectionsShot] = process.argv.slice(2);
// The connection rows as main.js sends them (connection-types), with a mix of states.
const types = require('../lib/connections').CONNECTION_TYPES.map(type => ({ id: type.id, name: type.name, description: type.description, doc: type.doc, docSection: type.docSection || null, copy: type.copy, editable: false, fields: [] }));
const STATES = ['connected', 'not-set-up', 'unreachable', 'set-up', 'stale'];
const items = types.map((type, i) => ({ id: type.id, state: STATES[i % STATES.length], place: 'here', minutes: 90 }));

async function open(browser, { theme = 'standard', date = '2026-12-07T12:00:00', refuse = [] }) {
    const tab = await browser.newPage();
    // The side panel: 35% of a 1920x1080 TV (lib/window-controls.js).
    await tab.setViewport({ width: 672, height: 1080 });
    const errors = [];
    tab.on('pageerror', error => errors.push(error.message));
    await tab.evaluateOnNewDocument(({ theme, date, refuse, types, items }) => {
        const RealDate = Date, fixed = new RealDate(date).getTime();
        window.Date = class extends RealDate { constructor(...args) { super(...(args.length ? args : [fixed])); } static now() { return fixed; } };
        const config = { ANNOUNCEMENTS_ENABLED: true, ANNOUNCEMENTS_AWAY: 'popup', CURIOSITY_LEVEL: 'normal', THINK_MODE: 'auto', WAKE_WORD: 'off', AVATAR_ENABLED: true, AVATAR_IDLE_ENABLED: true, THEME: theme, CHRISTMAS_BACKDROP: 'snow', VOICE_MODE: 'remote' };
        window.saved = [];
        const api = {
            settingsPresentation: async () => ({ layout: 'tv', panel: true }),
            takeSettingsSection: async () => null,
            // Enough of the other sections for them to load without error.
            faceStatus: async () => ({ enabled: false, people: [] }), speakerStatus: async () => ({ enabled: false, speakers: [] }), personOptions: async () => ({ people: [], links: [] }),
            listJournal: async () => ({ enabled: false, retentionDays: 30, entries: [] }),
            connectionTypes: async () => types, connectionsStatus: async () => ({ items, checkedAt: Date.now(), mode: 'local' }),
            googleStatus: async () => ({ state: 'signed-in', name: 'Alex' }), googleFollowedChannels: async () => [],
            // Memory (invented sample data): one kind to browse, a person, and a pet linked to them.
            memoryOverview: async () => ({ status: 'connected', total: 3, relationships: 1, labels: [{ label: 'Person', count: 2, text: '2 people' }, { label: 'Animal', count: 1, text: '1 animal' }], relationshipTypes: [], recent: [] }),
            memoryNamesOnTv: async () => { window.namesShown = true; return { shown: true }; },
            memoryList: async () => ({ status: 'ok', page: 0, pageSize: 20, total: 2, from: 1, to: 2, hasMore: false, items: [{ id: 1, name: 'Maya Fern', kind: 'Person', about: 'Owner of the house' }, { id: 2, name: 'Theo Fern', kind: 'Person' }] }),
            memoryEntity: async id => id === 1
                ? { status: 'ok', id: 1, name: 'Maya Fern', kind: 'Person', facts: [], groups: [{ type: 'HAS_PET', outgoing: true, total: 1, heading: 'Has pet', items: [{ id: 3, name: 'Biscuit', kind: 'Animal' }] }] }
                : { status: 'ok', id, name: 'Biscuit', kind: 'Animal', facts: [], groups: [] },
            getConfig: () => new Promise(done => setTimeout(() => done(config), 100)),
            // As a main process started before a choice existed would answer (lib/config-schema.js).
            saveSettings: async patch => {
                if (refuse.includes(patch.CHRISTMAS_BACKDROP)) throw new Error("Error invoking remote method 'save-settings': Error: Invalid christmas background");
                window.saved.push(patch); Object.assign(config, patch); return config;
            }
        };
        window.nodie = new Proxy(api, { get: (target, key) => key in target ? target[key] : async () => undefined });
    }, { theme, date, refuse, types, items });
    await tab.goto(`file://${page}`);
    await tab.waitForFunction(() => document.documentElement.classList.contains('tv') && !document.documentElement.classList.contains('tv-pending'));
    await new Promise(done => setTimeout(done, 300));
    const press = async (...keys) => { for (const key of keys) { await tab.keyboard.press(key); await new Promise(done => setTimeout(done, 120)); } };
    const focused = () => tab.evaluate(() => document.activeElement?.id || document.activeElement?.textContent?.trim());
    return { tab, press, focused, errors };
}

/** Open Appearance and move Down until the given control has focus (or give up). */
async function reach({ press, focused }, id) {
    await press('ArrowDown', 'Enter');
    for (let i = 0; i < 12 && await focused() !== id; i++) await press('ArrowDown');
    return focused();
}

(async () => {
    const browser = await puppeteer.launch({ headless: true, args: process.env.NODIE_TEST_NO_SANDBOX ? ['--no-sandbox', '--allow-file-access-from-files'] : ['--allow-file-access-from-files'] });
    try {
        for (const [theme, date] of [['christmas', '2026-07-01T12:00:00'], ['automatic', '2026-12-07T12:00:00']]) {
            const s = await open(browser, { theme, date });
            assert.equal(await s.tab.evaluate(() => getComputedStyle(document.getElementById('christmasBackdrop').closest('.setting-row')).display), 'flex', `${theme}: the row shows`);
            assert.equal(await reach(s, 'christmasBackdrop'), 'christmasBackdrop', `${theme}: the remote reaches Christmas background`);
            await s.tab.evaluate(() => { document.getElementById('toast').hidden = true; });
            if (shot && theme === 'automatic') await s.tab.screenshot({ path: shot });
            // Each background, chosen with the remote: OK opens the chooser, Down steps, OK chooses.
            for (const [steps, id] of [[1, 'flakes'], [1, 'scene'], [-2, 'snow']]) {
                await s.press('Enter', ...Array(Math.abs(steps)).fill(steps > 0 ? 'ArrowDown' : 'ArrowUp'), 'Enter');
                assert.deepEqual(await s.tab.evaluate(() => window.saved.at(-1)), { CHRISTMAS_BACKDROP: id });
                assert.equal(await s.tab.evaluate(() => document.getElementById('toast').textContent), 'Saved');
            }
            assert.deepEqual(s.errors, []);
            await s.tab.close();
        }
        for (const [theme, date] of [['automatic', '2026-07-01T12:00:00'], ['standard', '2026-12-07T12:00:00']]) {
            const s = await open(browser, { theme, date });
            assert.equal(await s.tab.evaluate(() => getComputedStyle(document.getElementById('christmasBackdrop').closest('.setting-row')).display), 'none', `${theme} on ${date}: no Christmas background`);
            assert.equal(await reach(s, 'christmasBackdrop'), 'theme', 'the Theme is the last control');
            // Choosing Christmas brings the row in, under the Theme.
            await s.press('Enter', 'ArrowUp', 'ArrowUp', 'ArrowUp', 'ArrowDown', 'Enter');
            assert.equal(await s.tab.evaluate(() => document.getElementById('theme').value), 'christmas');
            await s.press('ArrowDown');
            assert.equal(await s.focused(), 'christmasBackdrop', 'reachable straight after choosing Christmas');
            await s.tab.close();
        }
        // A main process older than "Falling snow" refuses it: the reason shows and the choice goes back.
        const s = await open(browser, { theme: 'christmas', date: '2026-12-07T12:00:00', refuse: ['flakes'] });
        await reach(s, 'christmasBackdrop');
        await s.press('Enter', 'ArrowDown', 'Enter');
        assert.equal(await s.tab.evaluate(() => document.getElementById('toast').textContent), 'Not saved: Invalid christmas background');
        assert.equal(await s.tab.evaluate(() => document.getElementById('christmasBackdrop').value), 'snow', 'the background in force is shown again');
        // Left from the first control column goes back to the list, then closes settings, like Back.
        let closed = false;
        await s.tab.exposeFunction('closedSettings', () => { closed = true; });
        await s.tab.evaluate(() => { window.close = () => window.closedSettings(); });
        await s.press('ArrowLeft');
        assert.equal(await s.focused(), 'AppearanceFace on · Christmas', 'Left leaves the section for the list');
        await s.press('ArrowLeft');
        await new Promise(done => setTimeout(done, 100));
        assert.equal(closed, true, 'Left at the first list closes settings');
        await s.tab.close();

        // Connections: one line each, all on screen, Google account last; OK opens one, Back closes it.
        const c = await open(browser, {});
        const names = await c.tab.evaluate(() => [...document.querySelectorAll('#tv-sections button:not([hidden]) .tv-section-name')].map(node => node.textContent));
        assert.ok(!names.includes('Google account'), 'no separate Google account section');
        for (let i = 0; i < names.indexOf('Connections'); i++) await c.press('ArrowDown');
        await c.press('Enter');
        await new Promise(done => setTimeout(done, 300));
        const layout = await c.tab.evaluate(() => {
            const pane = document.getElementById('tv-pane'), rows = [...document.querySelectorAll('#connections-list > li')];
            const px = selector => Math.min(...rows.map(row => parseFloat(getComputedStyle(row.querySelector(selector)).fontSize)));
            return { rows: rows.length, last: rows.at(-1).querySelector('h3').textContent, fits: pane.scrollHeight <= pane.clientHeight + 1, name: px('h3'), chip: px('.connection-pill'),
                lines: rows.every(row => row.getBoundingClientRect().height < 60), focus: getComputedStyle(document.activeElement).backgroundColor, opener: document.activeElement.className };
        });
        assert.equal(layout.rows, types.length + 1);
        assert.equal(layout.last, 'Google account');
        assert.ok(layout.fits, 'every connection is on screen without scrolling (1080p panel)');
        assert.ok(layout.lines, 'one line per connection');
        assert.ok(layout.name >= 24 && layout.chip >= 24, `readable at TV distance: names ${layout.name}px, chips ${layout.chip}px`);
        assert.equal(layout.opener, 'tv-connection-open', 'the first row has focus');
        assert.notEqual(layout.focus, 'rgba(0, 0, 0, 0)', 'the focused row is filled');
        if (connectionsShot) await c.tab.screenshot({ path: connectionsShot });
        assert.equal(await c.tab.evaluate(() => document.querySelector('#google-pill').textContent), 'Signed in as Alex');
        for (let i = 0; i < types.length; i++) await c.press('ArrowDown');
        await c.press('Enter');
        assert.equal(await c.focused(), 'google-fetch', 'opening Google account focuses its first button');
        assert.deepEqual(await c.tab.evaluate(() => [...document.querySelectorAll('#connections-list > li')].filter(row => row.getClientRects().length).map(row => row.id)), ['sec-google'], 'only the opened connection shows');
        assert.equal(await c.tab.evaluate(() => getComputedStyle(document.querySelector('#sec-google .google-privacy')).display), 'block', 'with its permission note');
        await c.press('Escape');
        assert.match(await c.focused(), /^Google account/, 'Back closes it, on its row');
        assert.equal(await c.tab.evaluate(() => document.querySelectorAll('#connections-list > li:not([hidden])').length), types.length + 1);
        await c.press('ArrowLeft');
        assert.equal(await c.focused(), `Connections${await c.tab.evaluate(() => document.querySelector('#tv-sections [aria-current] .tv-section-value').textContent)}`, 'then Left leaves Connections');
        assert.deepEqual(c.errors, []);
        await c.tab.close();

        // Memory: a kind asks before names go on the TV; then Left and Back each go up one level.
        const m = await open(browser, {});
        const rowOf = name => m.tab.evaluate(n => [...document.querySelectorAll('#tv-sections button:not([hidden])')].findIndex(b => b.textContent.startsWith(n)), name);
        for (let i = await rowOf('Advanced'); i > 0; i--) await m.press('ArrowDown');
        await m.press('Enter');
        for (let i = await rowOf('Memory'); i > 0; i--) await m.press('ArrowDown');
        await m.press('Enter');
        assert.equal(await m.focused(), '2 people', 'the first kind has focus');
        await m.press('Enter');
        assert.equal(await m.tab.evaluate(() => document.querySelector('.tv-overlay h2')?.textContent), 'Show memory names on the TV?');
        assert.equal(await m.focused(), 'Keep hidden', 'the safe answer is focused');
        await m.press('ArrowDown', 'Enter');
        await new Promise(done => setTimeout(done, 200));
        assert.equal(await m.tab.evaluate(() => window.namesShown), true);
        assert.match(await m.focused(), /^Maya Fern/, 'the list opens on its first row');
        await m.press('Enter');
        await new Promise(done => setTimeout(done, 200));
        assert.match(await m.focused(), /^Biscuit/);
        const crumbs = () => m.tab.evaluate(() => document.querySelector('.memory-crumbs').textContent);
        assert.equal(await crumbs(), 'Memory›People›Maya Fern');
        await m.press('Enter');
        await new Promise(done => setTimeout(done, 200));
        assert.equal(await crumbs(), 'Memory›People›Maya Fern›Biscuit');
        await m.press('ArrowLeft');
        assert.equal(await crumbs(), 'Memory›People›Maya Fern', 'Left goes up one level inside Memory');
        assert.match(await m.focused(), /^Biscuit/, 'on the row that was chosen');
        await m.press('Escape');
        assert.equal(await crumbs(), 'Memory›People', 'Back goes up one level too');
        assert.match(await m.focused(), /^Maya Fern/);
        await m.press('ArrowLeft');
        assert.equal(await m.focused(), '2 people', 'back at Memory, on the kind that was opened');
        await m.press('ArrowLeft');
        assert.match(await m.focused(), /^Memory/, 'then Left leaves Memory for the list');
        assert.deepEqual(m.errors, []);
        console.log('TV Settings: Christmas background shown, reachable, saved, refused saves put back; Left goes back; Connections compact with Google account; Memory browsing with Left/Back up a level');
    } finally {
        await browser.close();
    }
})().catch(error => { console.error(error); process.exit(1); });
