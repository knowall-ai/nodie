const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const { route, step, buildList, findSection } = require('../../modules/tv-settings-nav');

const pane = (kind, extra = {}) => ({ level: 'pane', kind, hasNeighbour: () => false, ...extra });
const type = (key, s) => route(key, s).type;

test('section list: Up/Down move, Right or OK enters, Back or Left closes settings', () => {
    const list = { level: 'list' };
    assert.deepEqual(route('ArrowDown', list), { type: 'list-move', delta: 1 });
    assert.deepEqual(route('ArrowUp', list), { type: 'list-move', delta: -1 });
    assert.equal(type('ArrowRight', list), 'enter-section');
    assert.equal(type('Enter', list), 'enter-section');
    assert.equal(type('Escape', list), 'close');
    assert.equal(type('ArrowLeft', list), 'close', 'Left at the first list closes settings, as Back does');
});

test('section pane: arrows move between controls; Back, or Left with nothing to the left, returns to the list', () => {
    const neighbours = new Set(['ArrowDown', 'ArrowRight']);
    const s = pane('button', { hasNeighbour: key => neighbours.has(key) });
    assert.deepEqual(route('ArrowDown', s), { type: 'move', key: 'ArrowDown' });
    assert.deepEqual(route('ArrowRight', s), { type: 'move', key: 'ArrowRight' });
    assert.equal(type('ArrowUp', s), 'ignore', 'the top of a section that fits is a stop, not a jump to the list');
    assert.equal(type('ArrowLeft', s), 'to-list', 'Left with nothing to the left goes back, as Back does');
    assert.equal(type('ArrowRight', pane('button')), 'ignore', 'Right with nothing to the right stays');
    assert.equal(type('Escape', s), 'to-list');
    neighbours.add('ArrowLeft');
    assert.equal(type('ArrowLeft', s), 'move', 'Left moves to a control on the same row');
});

test('Left goes back only where it has nothing else to do; Right never leaves a section', () => {
    const leaves = action => ['to-list', 'close', 'list-back'].includes(action);
    for (const kind of ['button', 'switch', 'select', 'scroll', 'text']) {
        const alone = pane(kind, { caret: 'empty', dirty: false, canScroll: { up: false, down: false }, paneCanScroll: { up: true, down: true } });
        assert.ok(!leaves(type('ArrowRight', alone)), `Right on ${kind}`);
        // A control to the left is reached first.
        assert.ok(!leaves(type('ArrowLeft', { ...alone, hasNeighbour: key => key === 'ArrowLeft' })), `Left beside a control on ${kind}`);
        // A switch is turned off with Left; anything else with nothing to the left goes back.
        assert.equal(type('ArrowLeft', alone), kind === 'switch' ? 'set-switch' : 'to-list', `Left alone on ${kind}`);
    }
    // A caret that can still move left keeps Left; an unsaved change is not thrown away by it.
    for (const caret of ['middle', 'end']) assert.equal(type('ArrowLeft', pane('text', { caret, dirty: false })), 'native', caret);
    assert.equal(type('ArrowLeft', pane('text', { caret: 'start', dirty: true })), 'ignore');
    // Choice lists and confirmations step with Left; they never close.
    for (const level of ['chooser', 'dialog']) assert.deepEqual(route('ArrowLeft', { level }), { type: 'step', delta: -1 });
});

test('switches: Left turns off, Right turns on, OK toggles; Up/Down still move on', () => {
    const s = pane('switch', { hasNeighbour: key => key === 'ArrowDown' });
    assert.deepEqual(route('ArrowLeft', s), { type: 'set-switch', on: false });
    assert.deepEqual(route('ArrowRight', s), { type: 'set-switch', on: true });
    assert.equal(type('Enter', s), 'activate');
    assert.deepEqual(route('ArrowDown', s), { type: 'move', key: 'ArrowDown' });
});

test('the section scrolls when there is no control further up or down', () => {
    const s = pane('button', { paneCanScroll: { up: true, down: true } });
    assert.deepEqual(route('ArrowDown', s), { type: 'pane-scroll', delta: 1 }, 'text after the last control comes into view');
    assert.deepEqual(route('ArrowUp', s), { type: 'pane-scroll', delta: -1 }, 'the heading and text above the first control come back');
    s.paneCanScroll = { up: false, down: false };
    assert.equal(type('ArrowDown', s), 'ignore');
    assert.equal(type('ArrowUp', s), 'ignore');
    assert.equal(type('ArrowDown', pane('button')), 'ignore', 'no scroll state: nothing to do');
});

test('a control more than a page away is reached a page at a time, so the text between is read', () => {
    let far = true;
    const s = pane('button', { hasNeighbour: () => true, farNeighbour: () => far, paneCanScroll: { up: true, down: true } });
    assert.deepEqual(route('ArrowDown', s), { type: 'pane-scroll', delta: 1 });
    assert.deepEqual(route('ArrowUp', s), { type: 'pane-scroll', delta: -1 });
    assert.deepEqual(route('ArrowRight', s), { type: 'move', key: 'ArrowRight' }, 'only Up/Down page');
    far = false;
    assert.deepEqual(route('ArrowDown', s), { type: 'move', key: 'ArrowDown' }, 'near enough: focus moves');
});

test('a section without controls, or a status block, scrolls its own contents first', () => {
    const s = pane('scroll', { canScroll: { up: true, down: true }, paneCanScroll: { up: true, down: true } });
    assert.deepEqual(route('ArrowDown', s), { type: 'scroll', delta: 1 });
    assert.deepEqual(route('ArrowUp', s), { type: 'scroll', delta: -1 });
    s.canScroll = { up: false, down: false };
    assert.deepEqual(route('ArrowDown', s), { type: 'pane-scroll', delta: 1 }, 'at the end of a status block the section takes over');
});

test('a list inside a group: Back returns to the first list instead of closing settings', () => {
    assert.equal(type('Escape', { level: 'list', nested: true }), 'list-back');
    assert.equal(type('Escape', { level: 'list', nested: false }), 'close');
    assert.equal(type('Enter', { level: 'list', nested: true }), 'enter-section');
    assert.equal(type('ArrowLeft', { level: 'list', nested: true }), 'list-back', 'Left goes up one level, as Back does');
});

test('OK: buttons and switches activate, choice lists open, status blocks do nothing', () => {
    assert.equal(type('Enter', pane('button')), 'activate');
    assert.equal(type('Enter', pane('switch')), 'activate');
    assert.equal(type(' ', pane('switch')), 'activate');
    assert.equal(type('Enter', pane('select')), 'open-chooser');
    assert.equal(type('Enter', pane('scroll')), 'ignore');
});

test('status blocks scroll with Up/Down until their edge, then focus moves on', () => {
    const s = pane('scroll', { canScroll: { up: false, down: true }, hasNeighbour: () => true });
    assert.deepEqual(route('ArrowDown', s), { type: 'scroll', delta: 1 });
    assert.deepEqual(route('ArrowUp', s), { type: 'move', key: 'ArrowUp' });
    s.canScroll.down = false;
    assert.deepEqual(route('ArrowDown', s), { type: 'move', key: 'ArrowDown' });
});

test('text fields: typing is native (Sofa\'s keyboard sends key presses), OK saves, Back discards then leaves', () => {
    const s = pane('text', { caret: 'middle', dirty: false, hasNeighbour: () => true });
    for (const key of ['a', 'Z', ' ', '5', 'Backspace', 'Delete']) assert.equal(type(key, s), 'native', key);
    assert.equal(type('ArrowLeft', s), 'native', 'caret moves inside the text');
    assert.equal(type('ArrowRight', s), 'native');
    assert.equal(type('Enter', s), 'save-text');
    assert.equal(type('ArrowDown', s), 'move', 'Up/Down always leave the field');
    s.caret = 'start';
    assert.equal(type('ArrowLeft', s), 'move', 'at the start, Left moves to a control on the same row');
    s.caret = 'end'; s.hasNeighbour = () => false;
    assert.equal(type('ArrowRight', s), 'ignore');
    assert.equal(type('ArrowLeft', s), 'native');
    s.caret = 'start';
    assert.equal(type('ArrowLeft', s), 'to-list', 'with nothing beside it, Left at the start goes back, as Back does');
    s.dirty = true;
    assert.equal(type('Escape', s), 'revert-text');
    s.dirty = false;
    assert.equal(type('Escape', s), 'to-list');
});

test('text fields are saved with OK only: leaving a field that saves by itself discards an unsaved change', () => {
    const s = pane('text', { caret: 'end', dirty: true, autosave: true, hasNeighbour: () => true });
    assert.equal(type('Enter', s), 'save-text');
    assert.deepEqual(route('ArrowDown', s), { type: 'move', key: 'ArrowDown', discard: true });
    assert.deepEqual(route('ArrowUp', s), { type: 'move', key: 'ArrowUp', discard: true });
    s.dirty = false;
    assert.deepEqual(route('ArrowDown', s), { type: 'move', key: 'ArrowDown' }, 'nothing to discard');
    // A field that belongs to a form (saved by the form's button) keeps what was typed.
    s.dirty = true; s.autosave = false;
    assert.deepEqual(route('ArrowDown', s), { type: 'move', key: 'ArrowDown' });
});

test('choice lists and confirmations: arrows step, OK chooses, Back cancels', () => {
    for (const level of ['chooser', 'dialog']) {
        assert.deepEqual(route('ArrowDown', { level }), { type: 'step', delta: 1 });
        assert.deepEqual(route('ArrowUp', { level }), { type: 'step', delta: -1 });
        assert.deepEqual(route('ArrowRight', { level }), { type: 'step', delta: 1 });
        assert.equal(type('Enter', { level }), 'choose');
        assert.equal(type('Escape', { level }), 'cancel');
        assert.equal(type('x', { level }), 'ignore', 'nothing leaks to the page behind');
    }
});

test('Back is always a way out: from every level and kind', () => {
    for (const s of [{ level: 'list' }, { level: 'chooser' }, { level: 'dialog' }, pane('button'), pane('switch'), pane('select'), pane('scroll'), pane('text', { dirty: false })]) {
        if (s.level === 'list') assert.equal(type('Escape', { ...s, nested: true }), 'list-back');
        assert.ok(['close', 'to-list', 'cancel'].includes(type('Escape', s)), JSON.stringify(s));
    }
    assert.equal(step(0, -1, 3), 0); assert.equal(step(2, 1, 3), 2); assert.equal(step(1, 1, 3), 2);
});

/** The sections of settings.html, as modules/settings-tv.js reads them from the data-tv-* attributes. */
function sectionsOfSettings() {
    const html = fs.readFileSync('settings.html', 'utf8');
    return [...html.matchAll(/<div class="section"([^>]*)>\s*<h2>([^<]*)<\/h2>/g)].map(([, attributes, heading]) => {
        const read = name => new RegExp(`${name}="([^"]*)"`).exec(attributes)?.[1] ?? null;
        return { name: read('data-tv-name'), heading, id: read('id'), group: read('data-tv-group'), key: read('data-tv-key'), hide: /\bdata-tv-hide\b/.test(attributes) };
    });
}
const source = fs.readFileSync('modules/settings-tv.js', 'utf8');
const between = (from, to) => source.slice(source.indexOf(from), source.indexOf(to));
const line = from => { const at = source.indexOf(from); return source.slice(at, source.indexOf('\n', at) + 1); };

test('section list: family sections first, then Advanced as a second list; desktop-only sections are left out', () => {
    const sections = sectionsOfSettings();
    const lists = buildList(sections);
    assert.deepEqual(lists.root.map(entry => entry.name), ['People', 'Appearance', 'Questions', 'Privacy', 'Connections', 'Advanced']);
    assert.deepEqual(lists.root.at(-1), { type: 'group', group: 'advanced', name: 'Advanced', id: 'advanced' });
    assert.deepEqual(lists.advanced.map(entry => entry.name), ['Name', 'Microphone', 'Thinking', 'Updates', 'System health', 'Activity log entries', 'Announcements']);
    const listed = [...lists.root, ...lists.advanced].map(entry => entry.name);
    for (const name of ['Keyboard shortcut']) assert.ok(!listed.includes(name), `${name} is for the desktop window only`);
    for (const entry of [...lists.root, ...lists.advanced].filter(entry => entry.type === 'section')) assert.equal(sections[entry.index].name, entry.name);
    for (const section of sections) {
        assert.equal(section.name, section.heading, `the list name and the heading of ${section.id} agree`);
        assert.match(section.id, /^sec-[a-z]+$/, 'every section has an id for its status and its reload');
    }
    // Developer-only fields stay off the TV.
    const html = fs.readFileSync('settings.html', 'utf8');
    for (const id of ['unmuteBackendUrl', 'voiceModel', 'globalHotkey']) {
        // The nearest enclosing element marked data-tv-hide (a whole section, or a block inside one).
        const before = html.slice(0, html.indexOf(`id="${id}"`));
        const hidden = before.lastIndexOf('data-tv-hide'), opened = before.lastIndexOf('<div', hidden);
        const depth = before.slice(opened).split('<div').length - before.slice(opened).split('</div>').length;
        assert.ok(hidden > 0 && depth > 0, `${id} is inside a desktop-only block`);
    }
    assert.match(html, /<option value="observe" data-tv-hide>/, 'the test-mode curiosity level is not offered on the TV');
});

test('buildList and findSection work from the attributes alone', () => {
    const sections = [{ name: 'A', id: 'sec-a' }, { name: 'B', id: 'sec-b', group: 'advanced', key: 'b' }, { name: 'C', id: 'sec-c', hide: true, key: 'c' }, { name: 'D', id: 'sec-d', key: 'd' }, { name: 'E', id: 'sec-e', group: 'extras' }];
    const lists = buildList(sections);
    assert.deepEqual(lists.root.map(entry => entry.name), ['A', 'D', 'Advanced', 'Extras']);
    assert.deepEqual(lists.advanced, [{ type: 'section', index: 1, name: 'B', id: 'sec-b' }]);
    assert.deepEqual(findSection(sections, 'd'), { list: 'root', position: 1, index: 3 });
    assert.deepEqual(findSection(sections, 'b'), { list: 'advanced', position: 0, index: 1 });
    assert.equal(findSection(sections, 'c'), null, 'a hidden section cannot be opened');
    assert.equal(findSection(sections, 'nope'), null);
    assert.equal(findSection(sections, null), null);
});

test('spoken deep links: every section main.js can open exists in settings.html by data-tv-key, not by its visible name', () => {
    const main = fs.readFileSync('main.js', 'utf8');
    const keys = JSON.parse(/const SETTINGS_SECTIONS = (\[[^\]]*\])/.exec(main)[1].replace(/'/g, '"'));
    assert.deepEqual(keys, ['people']);
    // "Open faces" / "open voices" (modules/spoken-controls.js) still land on People.
    assert.match(main, /const SETTINGS_SECTION_ALIASES = \{ voices: 'people', faces: 'people' \};/);
    assert.ok(main.indexOf('SETTINGS_SECTION_ALIASES[section]') < main.indexOf("throw new Error('Unknown settings section')"), 'aliases are resolved before the check');
    const sections = sectionsOfSettings();
    assert.deepEqual(findSection(sections, 'people'), { list: 'root', position: 0, index: sections.findIndex(s => s.id === 'sec-people') }, 'People is the first section in the main list, not under Advanced');
    // Renaming a section does not break the link: only the key matters.
    const renamed = sections.map(section => ({ ...section, name: `${section.name} (renamed)` }));
    for (const key of keys) assert.equal(findSection(renamed, key).index, findSection(sections, key).index);
    assert.doesNotMatch(source, /SECTION_TITLES|textContent\.trim\(\) === /, 'settings-tv.js no longer matches sections on their heading text');
    // The guided set-up is the first control in People: where the remote lands when it opens.
    const html = fs.readFileSync('settings.html', 'utf8');
    assert.match(html, /data-tv-key="people">\s*<h2>People<\/h2>\s*<!--[^]*?-->\s*<div class="enrol-slot" data-enrol-slot="people"><button id="enrol-person" type="button" class="btn-primary enrol-main">Set up face and voice<\/button><\/div>/);
    for (const gone of ['sec-voices', 'sec-faces', 'sec-match', 'enrol-face', 'speaker-forget', 'face-forget', 'person-save']) assert.ok(!html.includes(`id="${gone}"`), `${gone} is folded into People`);
});

/** The real key handler and view switching of modules/settings-tv.js, with the real router, without Electron. */
function tvPanel({ sectionMeta, controlsOf = () => [], stateOf }) {
    const document = { activeElement: null, events: [], dispatchEvent(event) { this.events.push(event.detail); }, getElementById: () => null };
    const focusable = name => ({ name, hidden: false, dataset: {}, focus() { document.activeElement = this; }, toggleAttribute() {} });
    const lists = buildList(sectionMeta);
    for (const [name, entries] of Object.entries(lists)) for (const entry of entries) { entry.button = focusable(`item:${entry.name}`); entry.button.dataset.list = name; entry.value = { textContent: '' }; }
    const sections = sectionMeta.map((section, index) => ({ ...focusable(`section:${section.name}`), id: section.id, contains: node => node === sections[index] || controlsOf(index).includes(node) }));
    const classes = new Set(), toasts = [];
    let closed = 0;
    const context = vm.createContext({
        document, route, findSection, lists, sections, meta: sectionMeta, items: [], places: { root: 0 }, list: 'root', cursor: 0, active: 0, level: 'list', overlay: null, lastInPane: null,
        CONFIG: { assistantName: 'ASSISTANT_NAME' }, CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
        root: { classList: { toggle: (name, on) => on ? classes.add(name) : classes.delete(name) } },
        heading: { textContent: '' }, crumb: { textContent: '' }, backLabel: { textContent: '' }, pane: { scrollTop: 40, clientHeight: 900, scrolled: [], scrollBy({ top }) { this.scrolled.push(top); } },
        window: { close: () => { closed++; } }, ui: { toast: text => toasts.push(text) },
        controls: () => classes.has('tv-in-section') ? controlsOf(context.active) : [],
        focusInPane: node => node.focus(), keepFocus: () => {}, visible: () => true, closeConnection: () => false,
        updateOkHint: () => {}, updateStatus: () => {}, saved: [], save(input, key) { context.saved.push([key, input.value]); },
        show: index => { context.active = index; },
        state: () => context.level !== 'pane' ? { level: context.level, nested: context.list !== 'root' } : stateOf(document.activeElement, context)
    });
    vm.runInContext(line('    const HINTS =') + between('    /** Put one list on screen', '    function show(index)') + between('    /** Drill-down', '    function state(current)') + between('    function onKey(event)', '    /** A modal list'), context);
    context.showList('root'); context.items[0].focus();
    const press = (key, repeat = false) => { let prevented = false; context.onKey({ key, repeat, preventDefault() { prevented = true; }, stopPropagation() {} }); return prevented; };
    return { context, document, press, classes, toasts, focusable, closedCount: () => closed, focused: () => document.activeElement?.name };
}

test('side panel drill-down: OK opens a section, Advanced opens a second list, Back goes up one level at a time', () => {
    const sectionMeta = [{ name: 'Appearance', id: 'sec-appearance' }, { name: 'Voices', id: 'sec-voices', key: 'voices' }, { name: 'Updates', id: 'sec-updates', group: 'advanced' }, { name: 'Health', id: 'sec-health', group: 'advanced' }];
    let control;
    const panel = tvPanel({ sectionMeta, controlsOf: index => index === 0 ? [control] : [], stateOf: current => pane(current === control ? 'switch' : 'scroll', { canScroll: { up: false, down: false } }) });
    control = Object.assign(panel.focusable('switch'), { checked: false, click() {} });
    const { context, press, classes, focused } = panel;

    assert.equal(context.backLabel.textContent, '', 'not set until a view is chosen');
    press('Enter');
    assert.equal(context.level, 'pane');
    assert.ok(classes.has('tv-in-section'), 'the section replaces the list');
    assert.equal(focused(), 'switch', 'its first control is focused once it is on screen');
    assert.equal(context.pane.scrollTop, 0);
    assert.equal(context.crumb.textContent, 'Settings · Appearance', 'the crumb names the section');
    assert.equal(context.backLabel.textContent, 'Back');
    assert.deepEqual(panel.document.events, ['sec-appearance'], 'opening a section asks settings.js to reload it');
    press('ArrowLeft');
    assert.equal(context.level, 'pane', 'Left on a switch turns it off; it does not leave the section');
    press('Escape');
    assert.equal(context.level, 'list');
    assert.ok(!classes.has('tv-in-section'), 'the list is back');
    assert.equal(focused(), 'item:Appearance');
    assert.equal(context.backLabel.textContent, 'Close settings');

    // A section without controls still opens and holds focus itself; OK does nothing there.
    press('ArrowDown'); press('Enter');
    assert.equal(focused(), 'section:Voices');
    press('Enter');
    assert.equal(context.level, 'pane');
    press('ArrowLeft');
    assert.equal(context.level, 'list', 'Left with nothing to its left leaves the section, as Back does');
    assert.equal(focused(), 'item:Voices');

    // Advanced is a list of its own.
    press('ArrowDown'); press('ArrowDown');
    assert.equal(focused(), 'item:Advanced', 'the list stops at its last row');
    press('Enter');
    assert.equal(context.list, 'advanced');
    assert.equal(context.level, 'list');
    assert.equal(context.heading.textContent, 'Advanced');
    assert.equal(focused(), 'item:Updates');
    assert.equal(context.backLabel.textContent, 'Back');
    assert.ok(context.lists.root.every(entry => entry.button.hidden) && context.lists.advanced.every(entry => !entry.button.hidden), 'only the group\'s rows are shown');
    press('ArrowDown'); press('Enter');
    assert.equal(context.active, 3);
    assert.equal(context.crumb.textContent, 'Settings · Health');
    press('Escape');
    assert.equal(focused(), 'item:Health', 'Back from a section returns to the list it was opened from');
    press('Escape');
    assert.equal(context.list, 'root');
    assert.equal(focused(), 'item:Advanced', 'Back from the group returns to its row');
    assert.equal(context.heading.textContent, 'Settings');
    assert.equal(panel.closedCount(), 0);
    press('Escape');
    assert.equal(panel.closedCount(), 1, 'Back at the first list closes settings');
});

test('side panel: Left goes up one level at a time like Back, but holding it never falls through to closing', () => {
    const sectionMeta = [{ name: 'Appearance', id: 'sec-appearance' }, { name: 'Updates', id: 'sec-updates', group: 'advanced' }];
    const { context, press, focused, closedCount } = tvPanel({ sectionMeta, stateOf: () => pane('scroll', { canScroll: { up: false, down: false } }) });
    press('ArrowDown'); press('Enter'); press('Enter');
    assert.equal(context.crumb.textContent, 'Settings · Updates');
    // Held down: the first press leaves the section; the repeats that follow do nothing.
    press('ArrowLeft', true);
    assert.equal(context.level, 'pane', 'a repeat alone never leaves');
    press('ArrowLeft');
    assert.equal(focused(), 'item:Updates');
    press('ArrowLeft', true); press('ArrowLeft', true);
    assert.equal(context.list, 'advanced', 'still in the group while Left is held');
    press('ArrowLeft');
    assert.equal(context.list, 'root');
    assert.equal(focused(), 'item:Advanced', 'Left from a group returns to its row, as Back does');
    press('ArrowLeft', true);
    assert.equal(closedCount(), 0);
    press('ArrowLeft');
    assert.equal(closedCount(), 1, 'Left at the first list closes settings, as Back does');
});

test('a spoken command opens its section wherever it is listed, cancelling an open chooser first', () => {
    const sectionMeta = [{ name: 'Appearance', id: 'sec-appearance' }, { name: 'People who speak', id: 'sec-voices', key: 'voices' }, { name: 'Deep', id: 'sec-deep', group: 'advanced', key: 'deep' }];
    const panel = tvPanel({ sectionMeta, stateOf: () => pane('scroll', { canScroll: { up: false, down: false } }) });
    const { context, press, focused } = panel;
    let cancelled = 0;
    context.overlay = { cancel: () => { cancelled++; context.overlay = null; } };
    context.openAt('voices');
    assert.equal(cancelled, 1);
    assert.equal(context.level, 'pane');
    assert.equal(context.active, 1);
    assert.equal(context.crumb.textContent, 'Settings · People who speak');
    press('Escape');
    assert.equal(focused(), 'item:People who speak', 'Back lands on that section\'s row');
    context.openAt('deep');
    assert.equal(context.list, 'advanced');
    assert.equal(context.active, 2);
    press('Escape');
    assert.equal(focused(), 'item:Deep');
    context.openAt('unknown');
    assert.equal(context.level, 'list', 'an unknown key changes nothing');
});

test('text fields in the panel: OK saves, moving on discards, a form field presses its Save button once', () => {
    const sectionMeta = [{ name: 'Name', id: 'sec-name' }];
    const field = { name: 'field', id: 'assistantName', value: 'Nodie', dataset: { tvSaved: 'Nodie' }, focus() {} };
    const formField = { name: 'form-field', id: 'person-name', value: 'Alice', dataset: { tvSubmit: 'person-save', tvSaved: '' }, focus() {} };
    let clicks = 0;
    const button = { name: 'save', disabled: false, click() { clicks++; }, focus() {} };
    const all = [field, formField, button];
    const panel = tvPanel({
        sectionMeta, controlsOf: () => all,
        stateOf: current => pane(current === button ? 'button' : 'text', { caret: 'end', autosave: current === field, dirty: current.dataset?.tvSaved !== current.value, hasNeighbour: key => key === 'ArrowDown', next: () => all[all.indexOf(current) + 1] })
    });
    const { context, press, document, toasts } = panel;
    for (const node of all) node.focus = function () { document.activeElement = this; };
    document.getElementById = id => id === 'person-save' ? button : null;
    press('Enter');
    assert.equal(document.activeElement, field);

    field.value = 'Nodie!';
    assert.equal(press('Enter'), true);
    assert.deepEqual(context.saved, [['ASSISTANT_NAME', 'Nodie!']], 'OK saves the field');
    field.value = 'Oops';
    press('ArrowDown');
    assert.equal(field.value, 'Nodie', 'leaving without OK puts the saved value back');
    assert.deepEqual(toasts, ['Change discarded']);
    assert.deepEqual(context.saved.length, 1, 'and saves nothing');
    assert.equal(document.activeElement, formField);

    press('Enter');
    assert.equal(clicks, 1, 'OK in a form field presses the form\'s button');
    press('Enter', true);
    assert.equal(clicks, 1, 'holding OK must not save again');
    button.disabled = true;
    press('Enter');
    assert.equal(clicks, 1, 'a save in progress must not be repeated');
    press('ArrowDown');
    assert.equal(formField.value, 'Alice', 'a form field keeps what was typed when focus moves to its button');
});

test('switches and scrolling in the panel: Left/Right set a switch only when it differs; the section scrolls past the last control', () => {
    const sectionMeta = [{ name: 'Appearance', id: 'sec-appearance' }];
    let clicks = 0;
    const control = { name: 'switch', checked: true, disabled: false, click() { clicks++; this.checked = !this.checked; }, focus() {} };
    const panel = tvPanel({ sectionMeta, controlsOf: () => [control], stateOf: () => pane('switch', { paneCanScroll: { up: false, down: true } }) });
    const { context, press, document } = panel;
    control.focus = function () { document.activeElement = this; };
    press('Enter');
    press('ArrowRight');
    assert.equal(clicks, 0, 'already on');
    press('ArrowLeft');
    assert.equal(clicks, 1);
    assert.equal(control.checked, false);
    press('ArrowLeft');
    assert.equal(clicks, 1, 'already off');
    press('ArrowRight');
    assert.equal(control.checked, true);
    assert.equal(context.level, 'pane');
    press('ArrowDown');
    assert.deepEqual(context.pane.scrolled, [540], 'Down past the last control scrolls the section by part of a page');
});

test('a text field keeps its baseline across a window focus bounce, so OK still saves what was typed', () => {
    const document = { activeElement: null };
    const context = vm.createContext({ document, CONFIG: { assistantName: 'ASSISTANT_NAME' } });
    vm.runInContext(between('    function enterText(input)', '    function setSofa(sofa)'), context);
    const dirty = input => input.dataset.tvSaved !== undefined && input.dataset.tvSaved !== input.value;
    const field = { id: 'assistantName', value: 'Nodie', dataset: {} };

    document.activeElement = field; context.enterText(field);
    assert.equal(field.dataset.tvSaved, 'Nodie');
    field.value = 'Nodie Two';
    // Sofa's keyboard (or any other window) takes the window's focus and gives it back: the field
    // gets focusout then focusin, but stays the active element throughout.
    context.leaveText(field);
    assert.equal(field.value, 'Nodie Two', 'the unsaved text survives the window losing focus');
    context.enterText(field);
    assert.equal(field.dataset.tvSaved, 'Nodie', 'the baseline is not replaced by the unsaved text');
    assert.equal(dirty(field), true, 'so OK still has something to save');
    assert.equal(route('Enter', pane('text', { dirty: dirty(field), autosave: true })).type, 'save-text');
    assert.equal(route('Escape', pane('text', { dirty: dirty(field), autosave: true })).type, 'revert-text');

    // Focus really moves on without OK: the change is dropped and the visit ends.
    document.activeElement = { id: 'elsewhere' };
    context.leaveText(field);
    assert.equal(field.value, 'Nodie');
    assert.equal('tvSaved' in field.dataset, false);

    // A form field keeps what was typed for its Save button; its baseline is still renewed per visit.
    const formField = { id: 'person-name', value: '', dataset: {} };
    document.activeElement = formField; context.enterText(formField);
    formField.value = 'Alice';
    document.activeElement = { id: 'person-save' };
    context.leaveText(formField);
    assert.equal(formField.value, 'Alice');
    formField.value = 'Bob';   // settings.js fills in another person's name
    document.activeElement = formField; context.enterText(formField);
    assert.equal(formField.dataset.tvSaved, 'Bob', 'Back restores the value the field had on this visit');
});

test('Google account is a row of Connections, not a section of its own, and keeps every control', () => {
    const html = fs.readFileSync('settings.html', 'utf8');
    const connections = html.slice(html.indexOf('id="sec-connections"'), html.indexOf('<p class="group-heading">Advanced</p>'));
    const list = connections.slice(connections.indexOf('<ul id="connections-list"'), connections.indexOf('</ul>'));
    assert.match(list, /<li class="connection google-account" id="sec-google" data-connection-local="google">\s*<div class="connection-head"><h3>Google account<\/h3><span id="google-pill" class="connection-pill"/);
    for (const id of ['google-status', 'google-message', 'google-device', 'google-url', 'google-code', 'google-sign-in', 'google-cancel', 'google-fetch', 'google-sign-out', 'google-channels', 'google-all', 'google-channel-list', 'google-save', 'google-followed']) assert.ok(list.includes(`id="${id}"`), id);
    assert.match(list, /class="google-privacy"/, 'the permission note stays');
    assert.ok(!/class="section[^"]*" id="sec-google"/.test(html), 'no separate section');
    // Not a manifest row: connections-status must not overwrite its chip with "Can't check".
    assert.ok(!/data-connection="google"/.test(html));
    const google = fs.readFileSync('modules/google-settings.js', 'utf8');
    assert.match(google, /event\.detail === 'sec-connections'/, 'reloads when Connections opens');
    assert.match(fs.readFileSync('settings.js', 'utf8'), /list\.insertBefore\(connectionRow\(type\), list\.querySelector\('\[data-connection-local\]'\)\)/, 'manifest rows go before it, so it stays last');
});

test('an opened connection closes back to the Connections list before Back or Left leaves the section', () => {
    const sectionMeta = [{ name: 'Connections', id: 'sec-connections' }];
    let open = false, control;
    const panel = tvPanel({ sectionMeta, controlsOf: () => [control], stateOf: () => pane('button') });
    control = panel.focusable('opener');
    panel.context.closeConnection = () => { const was = open; open = false; return was; };
    panel.press('Enter');
    open = true;
    panel.press('Escape');
    assert.equal(panel.context.level, 'pane', 'Back closed the connection, still in Connections');
    assert.equal(open, false);
    open = true;
    panel.press('ArrowLeft');
    assert.equal(panel.context.level, 'pane', 'Left with nothing to its left does the same');
    panel.press('ArrowLeft');
    assert.equal(panel.context.level, 'list', 'with none open, Left leaves the section');
});
