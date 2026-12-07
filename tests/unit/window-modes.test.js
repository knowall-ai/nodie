const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const { applySecondLaunch, displayKeepAwake } = require('../../lib/launch-flags');
const { PresenceGate, followWindow } = require('../../lib/presence');

// Exercise the actual main-process factory without starting Electron or services.
// launchMode is 'compact' (no flag), 'fullscreen' (--fullscreen: Nod.ie owns full screen)
// or 'tv' (--tv: a TV launcher such as Sofa manages the window).
function desktop(launchMode = 'compact', platform = 'linux') {
    const windows = [], trackers = [], keys = new Map(), saved = [];
    const source = fs.readFileSync(require.resolve('../../main'), 'utf8');
    const factory = source.slice(source.indexOf('    function createMainWindow('), source.indexOf('    app.whenReady().then('));
    const display = { x: 0, y: 0, width: 1920, height: 1080 };
    const screen = { getPrimaryDisplay: () => ({ workArea: { ...display } }), getDisplayMatching: () => ({ bounds: { ...display } }) };
    const settingsWindow = { setParentWindow(win) { this.parent = win; } };
    const context = vm.createContext({
        launchMode, mainWindow: null, pointerTracker: null, windowMode: null, settingsWindow, lipResidency: null,
        presenceGate: new PresenceGate(), followWindow, syncWindowPresence: () => {}, attentionSoon: () => {}, sendAttention: () => {},
        process: { platform, env: {} }, app: {}, logger: {}, dragTimer: null,
        stopDrag() {}, store: { get() {}, set(key, value) { saved.push([key, value]); } }, showSettings() {},
        globalShortcut: { register: (key, fn) => keys.set(key, fn), unregister: key => keys.delete(key) },
        Menu: { buildFromTemplate: items => ({ items, popup() {} }) },
        require(name) {
            if (name === 'electron') return { screen };
            if (name === './lib/window-controls') return require('../../lib/window-controls');
            if (name === './lib/window-hit-test') return { trackPointer() {
                const tracker = { stopped: false, interactive: false, stop() { this.stopped = true; }, setFullScreen(value) { this.interactive = value; } };
                trackers.push(tracker); return tracker;
            } };
            throw Error(name);
        },
        secureWindow(options) {
            const win = new EventEmitter();
            Object.assign(win, {
                options, bounds: { x: 0, y: 0, width: options.width, height: options.height },
                visible: true, destroyed: false, nativeFull: false, onTop: options.alwaysOnTop,
                webContents: Object.assign(new EventEmitter(), { sent: [], send(channel, value) { this.sent.push([channel, value]); } }),
                setAlwaysOnTop(value) { this.onTop = value; }, setResizable() {},
                getBounds() { return { ...this.bounds }; }, setBounds(bounds) { this.bounds = { ...bounds }; },
                setPosition(x, y) { Object.assign(this.bounds, { x, y }); },
                getPosition() { return [this.bounds.x, this.bounds.y]; },
                // Like Electron: a change of its own full-screen state resizes and emits an event.
                setFullScreen(value) {
                    if (value === this.nativeFull) return;
                    this.nativeFull = value;
                    if (value) { this.bounds = { ...display }; this.emit('resize'); this.emit('enter-full-screen'); } else this.emit('leave-full-screen');
                },
                isFullScreen() { return this.nativeFull; },
                isVisible() { return this.visible; }, isFocused() { return this.focused ?? true; }, isDestroyed() { return this.destroyed; }, isMinimized() { return Boolean(this.minimized); },
                minimize() { this.minimized = true; this.emit('minimize'); }, restore() { this.minimized = false; this.emit('restore'); },
                show() { this.visible = true; this.emit('show'); }, hide() { this.visible = false; this.emit('hide'); }, focus() { this.focused = true; },
                destroy() { assert.fail('Mode changes must never destroy the window'); }
            });
            windows.push(win); return win;
        }
    });
    vm.runInContext(factory, context);
    return { context, windows, trackers, keys, saved, create: () => context.createMainWindow() };
}
const escape = win => { let prevented = false; win.webContents.emit('before-input-event', { preventDefault() { prevented = true; } }, { type: 'keyDown', key: 'Escape' }); return prevented; };

test('--fullscreen (Nod.ie-owned) uses one normal window; Escape, restore and window-manager exits keep it full screen', () => {
    const d = desktop('fullscreen'); d.create();
    const win = d.context.mainWindow;
    assert.equal(win.options.type, undefined);
    assert.equal(win.nativeFull, true);
    assert.equal(d.keys.has('Escape'), false);
    assert.equal(escape(win), false, 'Escape is left to the page (Back closes the debug log)');
    assert.equal(win.nativeFull, true, 'and never leaves full screen');
    d.context.windowMode.action('restore');
    assert.equal(win.nativeFull, true);
    d.context.windowMode.action('tray');
    win.nativeFull = false;
    win.emit('leave-full-screen');
    assert.equal(win.nativeFull, true, 'an external exit is reversed');
    assert.equal(win.isVisible(), false);
    assert.equal(d.context.windowMode.isFullscreen(), true);
    d.context.windowMode.action('show');
    assert.equal(win.isVisible(), true);
    assert.equal(d.context.mainWindow, win);
    assert.equal(d.windows.length, 1);
    assert.equal(d.trackers[0].stopped, false);
});

test('--tv (launcher-managed) starts full screen in one normal window and respects an external exit instead of fighting it', () => {
    const d = desktop('tv'); d.create();
    const win = d.context.mainWindow;
    assert.equal(win.options.type, undefined);
    assert.equal(win.nativeFull, true);
    assert.equal(win.onTop, false, 'launcher overlays can appear above the full-screen window');
    assert.equal(d.keys.has('Escape'), false);
    assert.equal(escape(win), false, 'Escape is left to the page');
    assert.throws(() => d.context.windowMode.action('restore'), /TV launcher/);
    assert.throws(() => d.context.windowMode.action('tray'), /TV launcher/);
    assert.equal(win.isVisible(), true);
    // Sofa's screen-in-screen: it un-fullscreens Nod.ie and moves it into a corner.
    win.nativeFull = false;
    win.setBounds({ x: 1440, y: 790, width: 448, height: 252 });
    win.emit('leave-full-screen');
    win.emit('moved');
    assert.equal(win.nativeFull, false, 'Nod.ie does not re-enter full screen');
    assert.deepEqual(win.getBounds(), { x: 1440, y: 790, width: 448, height: 252 }, 'the old compact bounds are not restored');
    assert.equal(d.context.windowMode.isFullscreen(), false);
    assert.equal(d.trackers[0].interactive, true, 'the whole window stays interactive');
    assert.deepEqual(win.webContents.sent.at(-1), ['window-mode', { fullscreen: false, tv: true }]);
    assert.deepEqual(d.saved, [], 'the launcher geometry is never saved as the floating position');
    // Sofa returns it to full screen.
    win.nativeFull = true; win.emit('enter-full-screen');
    assert.equal(d.context.windowMode.isFullscreen(), true);
    assert.equal(win.onTop, false);
    assert.equal(d.windows.length, 1);
});

test('--tv follows a window-manager exit Electron does not report (X11): only the bounds change', () => {
    const d = desktop('tv'); d.create();
    const win = d.context.mainWindow;
    // Sofa removes _NET_WM_STATE_FULLSCREEN and moves the window; Electron still reports full screen.
    win.setBounds({ x: 1440, y: 790, width: 448, height: 252 }); win.emit('resize');
    assert.equal(win.nativeFull, true, 'no event, and Nod.ie does not toggle full screen back');
    assert.deepEqual(win.getBounds(), { x: 1440, y: 790, width: 448, height: 252 });
    assert.equal(d.context.windowMode.isFullscreen(), false);
    assert.deepEqual(win.webContents.sent.at(-1), ['window-mode', { fullscreen: false, tv: true }]);
    assert.equal(win.onTop, false, 'stacking is left to the launcher');
    // Sofa restores full screen.
    win.setBounds({ x: 0, y: 0, width: 1920, height: 1080 }); win.emit('resize');
    assert.equal(d.context.windowMode.isFullscreen(), true);
    assert.deepEqual(win.webContents.sent.at(-1), ['window-mode', { fullscreen: true, tv: true }]);
});

test('--fullscreen re-asserts full screen after a window-manager exit Electron does not report (X11)', () => {
    const d = desktop('fullscreen'); d.create();
    const win = d.context.mainWindow;
    win.setBounds({ x: 490, y: 210, width: 300, height: 300 }); win.emit('resize');
    assert.equal(win.nativeFull, true);
    assert.deepEqual(win.getBounds(), { x: 0, y: 0, width: 1920, height: 1080 });
    assert.equal(d.context.windowMode.isFullscreen(), true);
    assert.equal(d.windows.length, 1);
});

test('compact startup keeps existing dock and restores bounds without replacement', () => {
    const d = desktop('compact'); d.create();
    const win = d.context.mainWindow;
    assert.equal(win.options.type, 'dock');
    assert.equal(win.nativeFull, false);
    win.setBounds({ x: -100, y: 70, width: 300, height: 300 });
    d.context.windowMode.action('fullscreen');
    assert.equal(win.options.type, 'dock');
    assert.deepEqual(win.webContents.sent.at(-1), ['window-mode', { fullscreen: true, tv: false }]);
    d.keys.get('Escape')();
    win.emit('leave-full-screen');
    assert.deepEqual(win.getBounds(), { x: -100, y: 70, width: 300, height: 300 });
    assert.equal(d.context.windowMode.isFullscreen(), false);
    assert.equal(d.windows.length, 1);
});

test('repeated second launches retain the renderer and a single blocker in every mode', () => {
    for (const launchMode of ['compact', 'fullscreen', 'tv']) {
        const d = desktop(launchMode); d.create();
        const win = d.context.mainWindow;
        const notices = [];
        const app = new EventEmitter(); let starts = 0, stops = 0;
        const keepAwake = displayKeepAwake({ start() { return ++starts; }, isStarted: () => true, stop() { stops++; } }, app);
        win.hide();
        for (let i = 0; i < 2; i++) applySecondLaunch(['nodie', '--fullscreen', '--keep-awake'], {
            window: win, mode: launchMode, keepAwake, notify: message => notices.push(message)
        });
        assert.equal(win.isVisible(), true);
        assert.equal(win.focused, true);
        assert.equal(win.nativeFull, launchMode !== 'compact');
        assert.equal(d.windows.length, 1);
        assert.equal(d.trackers[0].stopped, false);
        assert.equal(notices.length, launchMode === 'fullscreen' ? 0 : 2, launchMode);
        assert.equal(starts, 1);
        app.emit('will-quit'); assert.equal(stops, 1);
    }
});

// showSettings(): the desktop window is unchanged; the full-screen modes get a right-hand side panel.
function settings(launchMode) {
    const source = fs.readFileSync(require.resolve('../../main'), 'utf8');
    const factory = source.slice(source.indexOf('    // Sections Nod.ie may open Settings at'), source.indexOf('    function shortcuts()'));
    // Nod.ie full screen on the second of two 4K displays.
    const displays = [{ workArea: { x: 0, y: 0, width: 3840, height: 2100 } }, { workArea: { x: 3840, y: 0, width: 3840, height: 2160 } }];
    const matched = [], created = [];
    const mainWindow = { focused: 0, getBounds: () => ({ x: 3840, y: 0, width: 3840, height: 2160 }), isDestroyed: () => false, isVisible: () => true, focus() { this.focused++; } };
    const context = vm.createContext({
        launchMode, mainWindow, settingsWindow: null,
        require(name) {
            if (name === 'electron') return { screen: { getDisplayMatching: bounds => { matched.push(bounds); return bounds.x >= 3840 ? displays[1] : displays[0]; } } };
            if (name === './lib/window-controls') return require('../../lib/window-controls');
            throw Error(name);
        },
        secureWindow(options, file) {
            const win = Object.assign(new EventEmitter(), { options, file, shown: false, focused: 0, destroyed: false, show() { this.shown = true; }, focus() { this.focused++; }, isDestroyed() { return this.destroyed; } });
            created.push(win); return win;
        }
    });
    vm.runInContext(factory, context);
    return { context, mainWindow, matched, created };
}

test('compact settings keep the ordinary desktop window', () => {
    const s = settings('compact'); s.context.showSettings();
    const { options } = s.created[0];
    assert.equal(options.width, 780); assert.equal(options.height, 850);
    assert.equal(options.frame, undefined); assert.equal(options.fullscreen, undefined); assert.equal(options.x, undefined);
    assert.equal(options.parent, s.mainWindow);
    assert.deepEqual(s.matched, [], 'the display is not consulted');
    s.created[0].emit('closed');
    assert.equal(s.mainWindow.focused, 0, 'desktop focus behaviour is unchanged');
});

test('full-screen modes open settings as a right-hand side panel on Nod.ie\'s display, above her but not always-on-top', () => {
    for (const launchMode of ['fullscreen', 'tv']) {
        const s = settings(launchMode); s.context.showSettings();
        const win = s.created[0], { options } = win;
        assert.equal(win.file, 'settings.html');
        assert.equal(options.fullscreen, undefined, 'not a second full-screen window');
        assert.deepEqual({ x: options.x, y: options.y, width: options.width, height: options.height }, { x: 3840 + 3840 - 1344, y: 0, width: 1344, height: 2160 }, launchMode);
        assert.equal(options.frame, false); assert.equal(options.skipTaskbar, true); assert.equal(options.resizable, false); assert.equal(options.movable, false);
        assert.equal(options.parent, s.mainWindow, 'a child window stacks above Nod.ie');
        assert.equal(options.alwaysOnTop, undefined, 'launcher overlays (Sofa\'s menu, keyboard) can still appear above it');
        assert.equal(options.show, false);
        win.emit('ready-to-show');
        assert.equal(win.shown, true); assert.equal(win.focused, 1);
        // A second request focuses the open panel instead of opening another.
        s.context.showSettings();
        assert.equal(s.created.length, 1); assert.equal(win.focused, 2);
        // Closing it (Back at the list) hands the remote back to Nod.ie.
        win.destroyed = true; win.emit('closed');
        assert.equal(s.context.settingsWindow, null);
        assert.equal(s.mainWindow.focused, 1);
    }
});

test('tray menu and notification open plain Settings, never passing Electron objects as a section', () => {
    const source = require('node:fs').readFileSync('main.js', 'utf8');
    assert.doesNotMatch(source, /click:\s*showSettings\b/, 'tray item must not pass its MenuItem as a section');
    assert.doesNotMatch(source, /\.on\('click',\s*showSettings\)/, 'notification click must not pass its event as a section');
});

// ---- Presence follows her own window (privacy: no live mic or camera when she is not visible) -------
test('her own window decides presence too: hidden, minimised, tray or destroyed is away; showing her re-evaluates', () => {
    for (const mode of ['compact', 'fullscreen', 'tv']) {
        const d = desktop(mode);
        const gate = d.context.presenceGate, told = [];
        gate.onChange = value => told.push(value);
        assert.equal(gate.value, 'away', `${mode}: no window yet is away (fail closed)`);
        d.create();
        const win = d.windows[0];
        assert.equal(gate.value, 'here', `${mode}: a visible window with the launcher here is here`);
        win.hide();
        assert.equal(gate.value, 'away', `${mode}: hidden (tray) is away`);
        win.show();
        assert.equal(gate.value, 'here', `${mode}: shown again is here`);
        win.minimize();
        assert.equal(gate.value, 'away', `${mode}: minimised is away`);
        win.restore();
        assert.equal(gate.value, 'here', `${mode}: restored is here`);
        assert.deepEqual(told, ['here', 'away', 'here', 'away', 'here'], `${mode}: told on every effective change, once each`);
        win.emit('closed');
        assert.equal(gate.value, 'away', `${mode}: a destroyed window is away`);
    }
});

test('launcher and window are two reasons: either one being away is away; a launcher here behind a hidden window is held', () => {
    const d = desktop('tv'); d.create();
    const gate = d.context.presenceGate, win = d.windows[0], told = [];
    gate.onChange = value => told.push(value);
    gate.set('away');
    win.hide(); win.show();
    assert.equal(gate.value, 'away', 'showing the window never overrides the launcher saying away');
    win.hide();
    gate.set('here');
    assert.equal(gate.value, 'away', 'launcher here while hidden does not reopen the microphone');
    assert.equal(gate.held, true);
    win.show();
    assert.equal(gate.value, 'here', 'the held here applies once she is visible');
    assert.deepEqual(told, ['away', 'here']);
});

test('the tray action and closing the window both leave her away (compact)', () => {
    const d = desktop('compact'); d.create();
    const gate = d.context.presenceGate, win = d.windows[0];
    d.context.windowMode.action('tray');
    assert.equal(gate.value, 'away', 'the spoken "hide to the tray" is away');
    d.context.windowMode.action('show');
    assert.equal(gate.value, 'here');
    d.context.app.isQuitting = false;
    win.emit('close', { preventDefault() {} });
    assert.equal(win.visible, false, 'closing hides to the tray');
    assert.equal(gate.value, 'away', 'closed to the tray is away');
    d.context.showMain();
    assert.equal(gate.value, 'here', 'showing her from the tray is here');
});
