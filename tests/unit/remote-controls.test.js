const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const nav = require('../../modules/spatial-nav');

// A tiny DOM: elements with rectangles laid out like the full-screen avatar window (1280x720).
function setup({ debugOn = false } = {}) {
    let keydown;
    const document = { activeElement: null, addEventListener: (_name, handler) => keydown = handler };
    const make = (id, rect, extra = {}) => ({
        id, rect, hidden: false, disabled: false, clicks: 0, parent: null, tag: 'button', scrollTop: 0, scrollHeight: 0, clientHeight: 0,
        getAttribute(name) { return this.attrs?.[name] ?? null; },
        getClientRects() { return this.hidden ? [] : [1]; },
        getBoundingClientRect() { return this.rect; },
        matches(selector) { return selector === 'button' ? this.tag === 'button' : selector === '[data-remote-scroll]' ? Boolean(this.scroll) : false; },
        closest(selector) {
            for (let el = this; el; el = el.parent) {
                if (selector === '[role="group"]' && el.role === 'group') return el;
                if (selector === '#debug-stream' && el.id === 'debug-stream') return el;
                if (selector === '[hidden],[inert]' && el.hidden) return el;
            }
            return null;
        },
        scrollBy({ top }) { this.scrollTop = Math.max(0, Math.min(this.scrollHeight - this.clientHeight, this.scrollTop + top)); },
        contains(other) { for (let el = other; el; el = el.parent) if (el === this) return true; return false; },
        focus() { document.activeElement = this; },
        blur() { if (document.activeElement === this) document.activeElement = null; },
        click() { this.clicks++; this.onclick?.(); },
        ...extra
    });
    const row = { id: 'avatar-controls', role: 'group', hidden: false, parent: null };
    const y = 650, w = 44;
    const mic = make('control-mic', { x: 534, y, width: w, height: w });
    const camera = make('control-camera', { x: 590, y, width: w, height: w });
    const speaker = make('control-speaker', { x: 646, y, width: w, height: w });
    const settings = make('control-settings', { x: 702, y, width: w, height: w });
    for (const el of [mic, camera, speaker, settings]) el.parent = row;
    const debug = make('control-debug', { x: 1192, y: 24, width: 64, height: 32 }, { attrs: { 'aria-pressed': String(debugOn) } });
    const panel = make('debug-stream', { x: 24, y: 24, width: 380, height: 608 }, { tag: 'aside', scroll: true, hidden: !debugOn, scrollHeight: 2000, clientHeight: 600 });
    const clear = make('debug-clear', { x: 36, y: 36, width: 120, height: 32 }); clear.parent = panel;
    debug.onclick = () => { const on = debug.attrs['aria-pressed'] !== 'true'; debug.attrs['aria-pressed'] = String(on); panel.hidden = !on; };
    const all = [debug, clear, panel, mic, camera, speaker, settings];
    document.querySelectorAll = () => all;
    document.getElementById = id => all.find(el => el.id === id);
    vm.runInNewContext(fs.readFileSync('modules/remote-controls.js', 'utf8'), { document, window: { NodieSpatialNav: nav } });
    const press = (key, options = {}) => { const event = { key, prevented: false, preventDefault() { this.prevented = true; }, ...options }; keydown(event); return event; };
    return { document, press, mic, camera, speaker, settings, debug, panel, clear };
}

test('Up from a row of round controls reaches Debug, not a row neighbour a few pixels higher', () => {
    // As on the TV: focus on Settings (scaled, slightly lower), Speaker beside it 6px higher, Debug top right.
    const settings = { x: 1404, y: 1988, width: 88, height: 88 };
    const speaker = { rect: { x: 1300, y: 1982, width: 88, height: 88 } };
    const debug = { rect: { x: 3584, y: 48, width: 128, height: 64 } };
    assert.equal(nav.nearest(settings, [speaker, debug], 'ArrowUp'), debug);
    assert.equal(nav.nearest(settings, [speaker, debug], 'ArrowLeft'), speaker);
});

test('nearest-neighbour rule: straight ahead beats closer-but-sideways, nothing behind is chosen', () => {
    const at = (x, y) => ({ rect: { x, y, width: 10, height: 10 } });
    const from = { x: 100, y: 100, width: 10, height: 10 };
    const ahead = at(100, 300), diagonal = at(220, 160), behind = at(100, 0);
    assert.equal(nav.nearest(from, [ahead, diagonal, behind], 'ArrowDown'), ahead);
    assert.equal(nav.nearest(from, [ahead, diagonal, behind], 'ArrowUp'), behind);
    assert.equal(nav.nearest(from, [ahead, diagonal, behind], 'ArrowRight'), diagonal);
    assert.equal(nav.nearest(from, [ahead, diagonal, behind], 'ArrowLeft'), null);
    assert.equal(nav.nearest(from, [at(102, 103)], 'ArrowDown'), null, 'overlapping centres are not "in that direction"');
    assert.equal(nav.opposite('ArrowUp'), 'ArrowDown');
});

test('arrows enter the controls and move the focus that OK activates', () => {
    const { document, press, mic, camera } = setup();
    press('ArrowDown'); assert.equal(document.activeElement, mic);
    press('ArrowRight'); assert.equal(document.activeElement, camera);
    press('Enter'); assert.equal(camera.clicks, 1);
    press('Enter', { repeat: true }); assert.equal(camera.clicks, 1);
    press('ArrowLeft'); assert.equal(document.activeElement, mic);
    press('ArrowLeft'); assert.equal(document.activeElement, mic, 'the row has an end');
});

test('Up from the controls row reaches Debug, Down returns to the control it came from, OK toggles it', () => {
    const { document, press, speaker, debug, mic } = setup();
    speaker.focus();
    press('ArrowUp'); assert.equal(document.activeElement, debug);
    press('Enter'); assert.equal(debug.getAttribute('aria-pressed'), 'true');
    press('Enter'); assert.equal(debug.getAttribute('aria-pressed'), 'false');
    press('ArrowDown'); assert.equal(document.activeElement, speaker, 'back to where focus came from');
    // Without a remembered origin, entering the row lands on its first control.
    debug.focus(); press('ArrowDown'); assert.equal(document.activeElement, mic);
});

test('entering the debug log from the bottom row, Up at its top still reaches Clear', () => {
    const { document, press, panel, clear, mic } = setup({ debugOn: true });
    mic.focus();
    for (let i = 0; i < 5 && document.activeElement !== panel; i++) press('ArrowUp');
    assert.equal(document.activeElement, panel, 'Up from the bottom row reaches the log');
    panel.scrollTop = 0; press('ArrowUp');
    assert.equal(document.activeElement, clear, 'Clear inside the tall log stays reachable');
});

test('Up from the bottom row lands on the debug log even when Clear (top right of it) scores nearer', () => {
    const { document, press, panel, clear, settings } = setup({ debugOn: true });
    // Header layout: Clear sits at the panel's top-right corner, closer to the controls' column.
    clear.rect = { x: 310, y: 36, width: 90, height: 32 };
    assert.equal(nav.nearest(settings.rect, [{ el: panel, rect: panel.rect }, { el: clear, rect: clear.rect }], 'ArrowUp').el, clear, 'geometry alone would pick Clear');
    settings.focus(); press('ArrowUp'); assert.equal(document.activeElement, panel);
    press('ArrowUp'); assert.equal(document.activeElement, clear, 'Up at the top of the log still reaches Clear');
    panel.focus(); press('ArrowRight');
    assert.notEqual(document.activeElement, clear, 'Right from the log leaves it, not to Clear inside it');
    assert.equal(document.activeElement.parent?.id, 'avatar-controls');
});

test('the debug log scrolls with Up/Down, then focus moves on; Back switches Debug off', () => {
    const { document, press, debug, panel, clear, mic } = setup({ debugOn: true });
    debug.focus();
    press('ArrowLeft'); assert.equal(document.activeElement, panel, 'entering the log from outside lands on the log, not on Clear inside it');
    press('ArrowUp'); assert.equal(document.activeElement, clear);
    press('ArrowDown'); assert.equal(document.activeElement, panel);
    press('ArrowDown'); assert.ok(panel.scrollTop > 0, 'Down scrolls the log');
    while (panel.scrollTop < panel.scrollHeight - panel.clientHeight) press('ArrowDown');
    press('ArrowUp'); assert.equal(document.activeElement, panel); assert.ok(panel.scrollTop < 1400);
    panel.scrollTop = 0; press('ArrowUp'); assert.equal(document.activeElement, clear, 'at the top, Up leaves the log');
    press('ArrowRight'); assert.equal(document.activeElement, debug);
    panel.focus();
    const back = press('Escape');
    assert.equal(back.prevented, true); assert.equal(debug.getAttribute('aria-pressed'), 'false'); assert.equal(panel.hidden, true); assert.equal(document.activeElement, debug);
    // With Debug off, Back is left for the launcher.
    assert.equal(press('Escape').prevented, false);
    mic.focus(); assert.equal(press('Escape').prevented, false);
});

test('hidden and disabled controls are skipped', () => {
    const { document, press, mic, camera, speaker, debug } = setup();
    mic.disabled = true; camera.hidden = true;
    press('ArrowDown'); assert.equal(document.activeElement, speaker);
    debug.hidden = true; press('ArrowUp'); assert.equal(document.activeElement, null, 'nothing above: the highlight is put away');
    press('ArrowRight'); assert.equal(document.activeElement, speaker, 'and comes back on the control it left');
});

test('Up from the device controls with nothing above puts the highlight away; Left/Right/Down/OK bring it back', () => {
    const { document, press, mic, camera, speaker, debug } = setup();
    debug.hidden = true; // As in the full-screen row today: nothing is above the device controls.
    press('ArrowDown'); press('ArrowRight'); assert.equal(document.activeElement, camera);
    const up = press('ArrowUp');
    assert.equal(up.prevented, true);
    assert.equal(document.activeElement, null, 'no control is focused, so none is highlighted');
    assert.equal(press('ArrowUp').prevented, false, 'Up again keeps it away and is left to the page');
    assert.equal(document.activeElement, null);
    for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowDown']) {
        press(key); assert.equal(document.activeElement, camera, `${key} brings it back where it was, without moving on`);
        press('ArrowUp'); assert.equal(document.activeElement, null);
    }
    const ok = press('Enter');
    assert.equal(ok.prevented, true);
    assert.equal(document.activeElement, camera, 'OK brings it back');
    assert.equal(camera.clicks, 0, 'without pressing the control');
    press('Enter'); assert.equal(camera.clicks, 1, 'the next OK presses it');
    // Left/Right still move along the row, and Up from any of them puts the highlight away.
    press('ArrowLeft'); assert.equal(document.activeElement, mic);
    press('ArrowUp'); assert.equal(document.activeElement, null);
    // A control that has gone since: the highlight returns to the row as before.
    mic.hidden = true; press('ArrowDown'); assert.equal(document.activeElement, camera);
    // Back is still the launcher's while the highlight is away.
    press('ArrowUp'); assert.equal(press('Escape').prevented, false);
});

test('Sofa device shortcuts target only named controls, ignore repeats and do not interrupt editing', () => {
    const { press, mic, camera, speaker } = setup();
    press('C', { ctrlKey: true, shiftKey: true }); assert.equal(camera.clicks, 1);
    press('C', { ctrlKey: true, shiftKey: true, repeat: true }); assert.equal(camera.clicks, 1);
    press('M', { ctrlKey: true, shiftKey: true }); assert.equal(mic.clicks, 1);
    press('S', { ctrlKey: true, shiftKey: true, target: { closest: () => ({}) } }); assert.equal(speaker.clicks, 0);
});

test('editing and launcher modifier shortcuts keep their normal behaviour', () => {
    const { document, press } = setup();
    press('ArrowRight', { ctrlKey: true }); assert.equal(document.activeElement, null);
    press('ArrowRight', { target: { closest: () => ({}) } }); assert.equal(document.activeElement, null);
});

// Introduction prompt: a name field the remote and Sofa's on-screen keyboard can use (#115's rules).
function promptSetup() {
    const handlers = {}, notices = [];
    const document = { activeElement: null, addEventListener: (name, handler) => { handlers[name] = handler; } };
    const el = (id, rect, extra = {}) => ({
        id, rect, hidden: false, disabled: false, clicks: 0, parent: null, tag: 'button', dataset: {},
        getAttribute() { return null; }, getClientRects() { return [1]; }, getBoundingClientRect() { return this.rect; },
        matches(selector) { return selector === 'button' ? this.tag === 'button' : selector === 'input[data-remote-text]' ? this.tag === 'input' && 'remoteText' in this.dataset : false; },
        closest(selector) { return selector === '[role="group"]' && this.parent?.role === 'group' ? this.parent : selector.startsWith('input') && this.tag === 'input' ? this : null; },
        contains(other) { return other === this; },
        focus() { const before = document.activeElement; if (before === this) return; document.activeElement = this; if (before) handlers.focusout?.({ target: before }); handlers.focusin?.({ target: this }); },
        click() { this.clicks++; }, ...extra
    });
    const row = { id: 'avatar-controls', role: 'group' };
    const mic = el('control-mic', { x: 534, y: 650, width: 44, height: 44 }); mic.parent = row;
    const name = el('name', { x: 520, y: 520, width: 240, height: 32 }, { tag: 'input', value: 'Zeffi', selectionStart: 5, selectionEnd: 5, dataset: { remoteText: '', remoteSubmit: 'recognition-confirm-save' } });
    const save = el('recognition-confirm-save', { x: 520, y: 570, width: 80, height: 32 });
    const cancel = el('recognition-cancel', { x: 610, y: 570, width: 80, height: 32 });
    const all = [name, save, cancel, mic];
    document.querySelectorAll = () => all;
    document.getElementById = id => all.find(e => e.id === id);
    const timers = [];
    vm.runInNewContext(fs.readFileSync('modules/remote-controls.js', 'utf8'), { document, setTimeout: fn => timers.push(fn), window: { NodieSpatialNav: nav, NodieRenderer: { showNotification: text => notices.push(text) } } });
    const press = (key, options = {}) => { const event = { key, target: document.activeElement, prevented: false, preventDefault() { this.prevented = true; }, ...options }; handlers.keydown(event); return event; };
    const settle = () => { while (timers.length) timers.shift()(); };
    return { document, press, settle, notices, mic, name, save, cancel };
}

test('introduction name field: reachable with the remote, OK saves, Back discards then leaves', () => {
    const { document, press, settle, notices, mic, name, save } = promptSetup();
    mic.focus();
    press('ArrowUp'); assert.equal(document.activeElement, save, 'Up from the controls reaches the prompt');
    press('ArrowUp'); assert.equal(document.activeElement, name, 'and the name field above it');
    assert.equal(name.dataset.remoteSaved, 'Zeffi', 'baseline recorded on the visit');
    // Typing is native, including Backspace and Space (Sofa's keyboard sends real key presses).
    for (const key of ['Backspace', 'a', ' ']) assert.equal(press(key).prevented, false);
    name.value = 'Zephie'; name.selectionStart = name.selectionEnd = 3;
    assert.equal(press('ArrowLeft').prevented, false, 'Left inside the text moves the caret');
    // Sofa's keyboard takes window focus: the field stays active, so the visit (and baseline) continue.
    settle(); assert.equal(name.dataset.remoteSaved, 'Zeffi');
    press('Escape'); assert.equal(name.value, 'Zeffi', 'Back puts the baseline back'); assert.deepEqual(notices, ['Change discarded']);
    assert.equal(document.activeElement, name, 'and stays in the field');
    press('Escape'); assert.equal(document.activeElement, save, 'Back again leaves the unchanged field for Confirm');
    settle(); assert.equal(name.dataset.remoteSaved, undefined, 'leaving ends the visit');
    press('ArrowUp'); name.value = 'Zephie';
    const ok = press('Enter'); assert.equal(ok.prevented, true); assert.equal(save.clicks, 1, 'OK in the field presses Confirm');
    press('Enter', { repeat: true }); assert.equal(save.clicks, 1, 'a held OK does not confirm twice');
    name.selectionStart = name.selectionEnd = 6;
    press('ArrowDown'); assert.equal(document.activeElement.tag, 'button', 'Down leaves the field');
});

test('the introduction prompt opts its name field in and starts each prompt with a fresh baseline', () => {
    const source = fs.readFileSync('modules/recognition-session.js', 'utf8');
    assert.match(source, /this\.nameInput\.dataset\.remoteText='';this\.nameInput\.dataset\.remoteSubmit='recognition-confirm-save';/);
    assert.match(source, /this\.confirmButton=b;b\.id='recognition-confirm-save';/);
    assert.match(source, /this\.nameInput\.value=result\.name;delete this\.nameInput\.dataset\?\.remoteSaved;/);
});
