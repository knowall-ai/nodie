'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const themes = require('../../lib/themes');
const { ThemeManager, headPose, lookOnlyChange, HEAD_TRACKS } = require('../../modules/theme-manager');
const { Snowfall, particles, positions, painter, canvasSize, WIDTH, FPS } = require('../../modules/snowfall');
const schema = require('../../lib/config-schema');
const copy = require('../../modules/settings-copy');

const html = fs.readFileSync('index.html', 'utf8');
const settings = fs.readFileSync('settings.html', 'utf8');
const base = fs.readFileSync('themes.css', 'utf8');
const christmas = fs.readFileSync('themes/christmas.css', 'utf8');
const local = (...args) => new Date(...args);
const rules = css => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}@]+)\{([^{}]*)\}/g)].map(m => ({ selectors: m[1].split(',').map(s => s.trim()), body: m[2] }));

test('the registry: Standard first, then Christmas; Automatic is a choice, not a theme', () => {
    assert.deepEqual(themes.THEMES.map(theme => theme.id), ['standard', 'christmas']);
    assert.deepEqual(themes.CHOICES, ['standard', 'christmas', 'automatic']);
    assert.equal(themes.DEFAULT, 'standard');
    for (const theme of themes.THEMES) {
        assert.match(theme.id, /^[a-z][a-z-]*$/);
        assert.ok(theme.name);
        if (theme.season) for (const day of theme.season) assert.match(day, /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, theme.id);
        for (const option of theme.options || []) {
            assert.ok(option.choices.some(choice => choice.id === option.default), `${theme.id} ${option.id} default`);
            assert.match(option.key, /^[A-Z_]+$/);
        }
    }
    for (const file of themes.files()) assert.ok(fs.statSync(file).size > 1000 && fs.statSync(file).size < 200000, file);
});

test('Automatic picks Christmas from the first to the last moment of December, local date, and Standard otherwise', () => {
    assert.equal(themes.resolve('automatic', local(2026, 10, 30, 23, 59, 59)), 'standard');
    assert.equal(themes.resolve('automatic', local(2026, 11, 1, 0, 0, 0)), 'christmas');
    assert.equal(themes.resolve('automatic', local(2026, 11, 31, 23, 59, 59)), 'christmas');
    assert.equal(themes.resolve('automatic', local(2027, 0, 1, 0, 0, 0)), 'standard');
    for (const date of [local(2026, 5, 1), local(2026, 11, 24)]) {
        assert.equal(themes.resolve('christmas', date), 'christmas');
        assert.equal(themes.resolve('standard', date), 'standard');
        assert.equal(themes.resolve('pirate', date), 'standard');
    }
});

test('a season may wrap the new year', () => {
    assert.equal(themes.inSeason(['12-20', '01-06'], local(2026, 11, 19)), false);
    assert.equal(themes.inSeason(['12-20', '01-06'], local(2026, 11, 31)), true);
    assert.equal(themes.inSeason(['12-20', '01-06'], local(2027, 0, 6, 23)), true);
    assert.equal(themes.inSeason(['12-20', '01-06'], local(2027, 0, 7)), false);
    assert.equal(themes.inSeason(['10-25', '10-31'], local(2026, 9, 31)), true);
});

test('Automatic re-checks at the next local midnight, and at least hourly', () => {
    assert.equal(themes.nextCheck(local(2026, 10, 30, 23, 59, 0)), 61000);
    assert.equal(themes.nextCheck(local(2026, 11, 7, 9, 0, 0)), 3600000);
    assert.ok(themes.nextCheck(local(2026, 11, 31, 23, 59, 59, 999)) >= 1000);
});

test('the Theme setting is validated, stored as "theme", and defaults to Standard with snow', () => {
    assert.equal(schema.aliases.THEME, 'theme');
    assert.equal(schema.aliases.CHRISTMAS_BACKDROP, 'christmasBackdrop');
    assert.equal(schema.aliases.CHRISTMAS_MODE, undefined, 'the old key is read, not written');
    const defaults = schema.normalize({});
    assert.equal(defaults.THEME, 'standard');
    assert.equal(defaults.CHRISTMAS_BACKDROP, 'snow');
    assert.equal(schema.normalize({ theme: 'automatic', christmasBackdrop: 'scene' }).CHRISTMAS_BACKDROP, 'scene');
    assert.equal(schema.normalize({ theme: 'pirate' }).THEME, 'standard');
    for (const choice of themes.CHOICES) assert.doesNotThrow(() => schema.validateSettingsPatch({ THEME: choice }));
    assert.throws(() => schema.validateSettingsPatch({ THEME: 'pirate' }), /theme/);
    assert.throws(() => schema.validateSettingsPatch({ CHRISTMAS_BACKDROP: 'url(x)' }), /christmas background/);
    assert.throws(() => schema.validateSettingsPatch({ CHRISTMAS_MODE: 'on' }), /Unsupported/);
});

test('the older Christmas setting still reads: off is Standard, on is Christmas, auto is Automatic', () => {
    assert.equal(schema.normalize({ christmasMode: 'off' }).THEME, 'standard');
    assert.equal(schema.normalize({ christmasMode: 'on' }).THEME, 'christmas');
    assert.equal(schema.normalize({ christmasMode: 'auto' }).THEME, 'automatic');
    assert.equal(schema.normalize({ CHRISTMAS_MODE: 'on' }).THEME, 'christmas');
    assert.equal(schema.normalize({ theme: 'standard', christmasMode: 'on' }).THEME, 'standard', 'a saved theme wins');
});

test('the saved Christmas setting moves to the Theme setting once, at startup', () => {
    const store = data => ({ data, has: key => key in data, get: key => data[key], set: (key, value) => { data[key] = value; }, delete: key => { delete data[key]; } });
    for (const [old, theme] of [['off', 'standard'], ['on', 'christmas'], ['auto', 'automatic']]) {
        const s = store({ christmasMode: old, christmasBackdrop: 'scene' });
        assert.equal(themes.migrateStore(s), true);
        assert.deepEqual(s.data, { theme, christmasBackdrop: 'scene' });
        assert.equal(themes.migrateStore(s), false, 'nothing left to move');
    }
    const kept = store({ christmasMode: 'on', theme: 'standard' });
    themes.migrateStore(kept);
    assert.deepEqual(kept.data, { theme: 'standard' });
    assert.match(fs.readFileSync('main.js', 'utf8'), /require\('\.\/lib\/themes'\)\.migrateStore\(store\)/);
});

test('only a look change (theme or its options) skips the restart of the microphone and conversation', () => {
    const before = schema.normalize({ theme: 'standard', voiceModel: 'a' });
    assert.equal(lookOnlyChange(before, { ...before, THEME: 'christmas' }), true);
    assert.equal(lookOnlyChange(before, { ...before, CHRISTMAS_BACKDROP: 'scene' }), true);
    assert.equal(lookOnlyChange(before, { ...before, THEME: 'christmas', VOICE_MODEL: 'b' }), false);
    assert.equal(lookOnlyChange(before, { ...before }), false);
    assert.equal(lookOnlyChange(undefined, before), false);
});

/** A small DOM: enough for ThemeManager. */
function dom() {
    const make = (tag = 'div') => {
        const node = { tag, children: [], hidden: false, style: {}, dataset: {}, attributes: {}, listeners: {},
            append(...kids) { for (const kid of kids) { kid.parent = this; this.children.push(kid); } }, prepend(kid) { kid.parent = this; this.children.unshift(kid); },
            remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.removed = true; },
            setAttribute(name, value) { this.attributes[name] = value; }, getAttribute(name) { return this.attributes[name] ?? null; },
            querySelector() { return this.img || null; },
            addEventListener(name, fn) { this.listeners[name] = fn; }, removeEventListener(name) { delete this.listeners[name]; } };
        return node;
    };
    const body = make('body'), head = make('head'), headwear = make(), wearing = make(), shadow = make(), idle = make('video');
    wearing.img = make('img'); wearing.img.dataset.headwear = 'image';
    shadow.img = make('img'); shadow.img.dataset.headwear = 'shadow';
    let frame = null;
    idle.src = 'assets/avatars/nodie-look-right.mp4'; idle.style.opacity = '1';
    idle.requestVideoFrameCallback = fn => { frame = fn; };
    const document = { body, head, createElement: make,
        getElementById: id => id === 'theme-stylesheet' ? head.children.find(child => child.id === id) || null : ({ 'theme-headwear': headwear, 'avatar-idle': idle })[id] || null,
        querySelectorAll: () => [wearing, shadow] };
    const timers = [];
    return { document, body, head, headwear, wearing, shadow, idle, timers, presentFrame: mediaTime => { const fn = frame; frame = null; fn?.(0, { mediaTime }); },
        setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} };
}
const manager = (d, now = () => local(2026, 6, 1)) => new ThemeManager({ document: d.document, setTimer: d.setTimer, clearTimer: d.clearTimer, now });

test('Christmas: data-theme and its option on <body>, its stylesheet, the hat and one canvas of snow', () => {
    const d = dom(), theme = manager(d);
    theme.setConfig(schema.normalize({}));
    assert.equal(d.body.dataset.theme, 'standard');
    assert.equal(d.head.children.length, 0, 'Standard loads no stylesheet');
    assert.equal(d.headwear.hidden, true);
    assert.equal(d.body.children.length, 0);
    theme.setConfig(schema.normalize({ theme: 'christmas' }));
    assert.equal(d.body.dataset.theme, 'christmas');
    assert.equal(d.body.dataset.themeBackground, 'snow');
    assert.equal(d.head.children[0].getAttribute('href'), 'themes/christmas.css');
    assert.equal(d.headwear.hidden, false); assert.equal(d.shadow.hidden, false);
    assert.equal(d.wearing.img.getAttribute('src'), 'assets/christmas/hat.webp');
    assert.equal(d.shadow.img.getAttribute('src'), 'assets/christmas/hat-shadow.webp');
    assert.equal(d.wearing.img.style.cssText, 'left:6.6%;top:-36%;width:90.8%;height:89.8%');
    const container = d.body.children[0];
    assert.equal(container.id, 'theme-particles');
    assert.equal(container.tag, 'canvas');
    assert.equal(container.attributes['aria-hidden'], 'true');
    assert.equal(theme.snow.flakes.length, 48);
    theme.setConfig(schema.normalize({ theme: 'christmas', christmasBackdrop: 'scene' }));
    assert.equal(d.body.dataset.themeBackground, 'scene');
    assert.equal(d.body.children.length, 1, 'no second canvas');
    assert.equal(d.head.children.length, 1, 'no second stylesheet');
    theme.setConfig(schema.normalize({ theme: 'standard', christmasBackdrop: 'scene' }));
    assert.equal(d.body.dataset.theme, 'standard');
    assert.equal(d.body.dataset.themeBackground, undefined, 'options belong to their theme');
    assert.equal(d.head.children.length, 0);
    assert.equal(d.headwear.hidden, true); assert.equal(d.shadow.hidden, true);
    assert.equal(container.removed, true);
});

test('Automatic switches to Christmas at midnight on 1 December and back on 1 January, without a restart', () => {
    const d = dom();
    let now = local(2026, 10, 30, 23, 59, 30);
    const theme = manager(d, () => now);
    theme.setConfig(schema.normalize({ theme: 'automatic' }));
    assert.equal(d.body.dataset.theme, 'standard');
    assert.equal(d.timers.at(-1).ms, 31000);
    now = local(2026, 11, 1, 0, 0, 1); d.timers.at(-1).fn();
    assert.equal(d.body.dataset.theme, 'christmas');
    assert.equal(d.headwear.hidden, false);
    now = local(2027, 0, 1, 0, 0, 1); d.timers.at(-1).fn();
    assert.equal(d.body.dataset.theme, 'standard');
    const scheduled = d.timers.length;
    theme.setConfig(schema.normalize({ theme: 'christmas' }));
    assert.equal(d.timers.length, scheduled, 'a chosen theme needs no date checks');
});

test('the hat follows the head during a glance and rests when the idle clip is hidden or paused', () => {
    const d = dom(), theme = manager(d);
    theme.setConfig(schema.normalize({ theme: 'christmas' }));
    d.presentFrame(36 / 25);
    assert.match(d.shadow.style.transform, /^translate\(-1\.\d\d%, -0\.\d\d%\) rotate\(/);
    assert.equal(d.wearing.style.transform, d.shadow.style.transform, 'hat and shadow move together');
    d.idle.style.opacity = '0'; d.presentFrame(36 / 25);
    assert.equal(d.shadow.style.transform, '');
    d.idle.style.opacity = '1'; d.presentFrame(36 / 25);
    d.idle.listeners.pause();
    assert.equal(d.shadow.style.transform, '');
    assert.match(d.shadow.style.transition, /160ms/);
    d.presentFrame(36 / 25);
    theme.setConfig(schema.normalize({ theme: 'standard' }));
    d.presentFrame(36 / 25);
    assert.equal(d.shadow.style.transform, '', 'no tracking without headwear');
});

test('the head track is small, starts and ends at rest, and blink-only clips do not move the hat', () => {
    assert.deepEqual(Object.keys(HEAD_TRACKS).sort(), ['nodie-head-tilt', 'nodie-look-left', 'nodie-look-right']);
    for (const [clip, track] of Object.entries(HEAD_TRACKS)) {
        for (const [x, y, roll] of track) assert.ok(Math.abs(x) < 2 && Math.abs(y) < 1 && Math.abs(roll) < 1.8, clip);
        for (const value of [...track[0], ...track.at(-1)]) assert.ok(Math.abs(value) <= 0.05, `${clip} rests at its ends`);
    }
    assert.deepEqual(headPose('nodie-idle-blink', 2), [0, 0, 0]);
    assert.deepEqual(headPose('nodie-look-left', NaN), [0, 0, 0]);
    assert.ok(headPose('nodie-look-left', 1.5)[0] > 0.5);
});

test('particles vary in size, speed, sway and brightness, and nearer ones fall faster', () => {
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const list = particles(48, random);
    const spread = key => Math.max(...list.map(f => f[key])) - Math.min(...list.map(f => f[key]));
    assert.ok(spread('size') > 0.4 && spread('duration') > 8 && spread('sway') > 1 && spread('opacity') > 0.3);
    for (const item of list) assert.ok(item.delay <= 0 && item.delay >= -item.duration && item.opacity <= 0.85);
    const big = list.reduce((a, b) => (b.size > a.size ? b : a)), small = list.reduce((a, b) => (b.size < a.size ? b : a));
    assert.ok(big.duration < small.duration);
});

test('the snow canvas shows only full screen, here, outside the corner and while the page shows', () => {
    assert.doesNotMatch(base, /@keyframes|\.particle/, 'no CSS particle animations: a worker draws the snow');
    assert.match(rules(base).find(r => r.selectors.includes('#theme-particles')).body, /display:\s*none/);
    const shown = rules(base).filter(r => /display:\s*block/.test(r.body) && r.selectors.some(s => s.endsWith('#theme-particles')));
    assert.deepEqual(shown.flatMap(r => r.selectors), ['body.fullscreen #theme-particles'], 'only full screen');
    const hidden = rules(base).find(r => r.selectors.includes('body.away #theme-particles'));
    for (const selector of ['body.tv-corner #theme-particles', 'body.page-hidden #theme-particles']) assert.ok(hidden.selectors.includes(selector), selector);
    assert.match(hidden.body, /display:\s*none/);
    assert.ok(base.indexOf('body.away #theme-particles') > base.indexOf('body.fullscreen #theme-particles { display: block; }'), 'later, so it wins at equal specificity');
    assert.match(rules(base).find(r => r.selectors.includes('#theme-particles')).body, /pointer-events:\s*none/);
});

/** A canvas whose 2D context counts what is drawn. */
function fakeCanvas() {
    const calls = { clear: 0, images: 0 };
    const ctx = { clearRect: () => calls.clear++, drawImage: () => calls.images++, globalAlpha: 1,
        createRadialGradient: () => ({ addColorStop() {} }), fillRect() {} };
    return { calls, width: 0, height: 0, getContext: () => ctx, ownerDocument: { createElement: () => ({ getContext: () => ctx }) } };
}
function frames() {
    const queue = new Map(); let id = 0, time = 0;
    return { queue, frame: fn => { queue.set(++id, fn); return id; }, cancel: n => queue.delete(n), now: () => time,
        advance(seconds) { time += seconds; const due = [...queue.values()]; queue.clear(); due.forEach(fn => fn()); } };
}

test('flakes fall from above the top to below the bottom, sway, and rest where they lie when still', () => {
    const list = particles(48, () => 0.5);
    const at = t => positions(list, t, 960, 540)[0];
    const [, top, size] = at(-list[0].delay), [, bottom] = at(-list[0].delay + list[0].duration * 0.999);
    assert.ok(top < 0 && top >= -3 * size - 0.01, 'starts just above the top');
    assert.ok(bottom > 540, 'leaves below the bottom');
    assert.notEqual(at(1)[0], at(1 + list[0].swayDuration / 2)[0], 'sways');
    assert.deepEqual(positions(list, null, 960, 540)[0], [list[0].x * 9.6, list[0].rest * 5.4, list[0].size * 5.4]);
    assert.deepEqual(canvasSize(3840, 2160), { width: WIDTH, height: 540 }, 'the same small drawing on a 4K screen');
    assert.deepEqual(canvasSize(1920, 1200), { width: WIDTH, height: 600 });
});

test('the drawing runs at 30 fps only while running; reduced motion draws one still frame and requests none', () => {
    const canvas = fakeCanvas(), clock = frames();
    const paint = painter(canvas, particles(48), clock);
    paint.size(960, 540);
    paint.set({ running: true });
    assert.equal(canvas.calls.clear, 1);
    assert.equal(canvas.calls.images, 48);
    for (let i = 0; i < 60; i++) clock.advance(1 / 60);
    assert.ok(canvas.calls.clear >= 29 && canvas.calls.clear <= 32, `about ${FPS} frames a second, not 60 (${canvas.calls.clear})`);
    paint.set({ running: false });
    assert.equal(clock.queue.size, 0, 'stopped: no frame requested');
    const drawn = canvas.calls.clear;
    clock.advance(1);
    assert.equal(canvas.calls.clear, drawn);
    paint.set({ running: false, still: true });
    assert.equal(canvas.calls.clear, drawn + 1, 'one still frame');
    assert.equal(clock.queue.size, 0, 'and no loop');
    assert.equal(paint.running, false);
});

test('Snowfall hands the canvas to a worker and tells it only about changes; without one it draws on the page', () => {
    const posted = [];
    class FakeWorker { constructor(url) { this.url = url; } postMessage(message, transfer) { posted.push({ message, transfer }); } terminate() { this.terminated = true; } }
    const offscreen = { offscreen: true };
    const canvas = { transferControlToOffscreen: () => offscreen };
    const snow = new Snowfall({ canvas, count: 48, view: { innerWidth: 1920, innerHeight: 1080 }, Worker: FakeWorker });
    assert.equal(snow.worker.url, 'modules/snowfall.js');
    assert.equal(posted[0].message.type, 'init');
    assert.equal(posted[0].message.canvas, offscreen);
    assert.deepEqual(posted[0].transfer, [offscreen]);
    assert.deepEqual([posted[0].message.width, posted[0].message.height], [960, 540]);
    snow.set({ running: true }); snow.set({ running: true });
    snow.set({ running: true, still: true });
    assert.deepEqual(posted.slice(1).map(p => p.message.state), [{ running: true, still: false }, { running: false, still: true }], 'repeats are not sent; still never runs');
    snow.dispose();
    assert.deepEqual(posted.at(-1).message.state, { running: false, still: false });
    assert.equal(snow.worker, null);
    // No OffscreenCanvas: the same loop on the page.
    const page = fakeCanvas(), clock = frames();
    const local = new Snowfall({ canvas: page, count: 12, view: { innerWidth: 1280, innerHeight: 720, requestAnimationFrame: clock.frame, cancelAnimationFrame: clock.cancel } });
    assert.equal(local.worker, undefined);
    local.set({ running: false, still: true });
    assert.equal(page.calls.images, 12);
    assert.equal(clock.queue.size, 0);
});

test('a Worker that cannot be made leaves the canvas on the page; a failure after the hand-over means no snow, never an error', () => {
    const warn = console.warn, warnings = []; console.warn = (...args) => warnings.push(args.join(' '));
    try {
        // Throwing constructor: the canvas was never transferred, so the page draws it.
        const page = fakeCanvas(), clock = frames();
        let transfers = 0;
        page.transferControlToOffscreen = () => { transfers++; return {}; };
        class Refused { constructor() { throw new Error('worker blocked'); } }
        const view = { innerWidth: 1920, innerHeight: 1080, requestAnimationFrame: clock.frame, cancelAnimationFrame: clock.cancel };
        const local = new Snowfall({ canvas: page, count: 8, view, Worker: Refused });
        assert.equal(transfers, 0, 'the worker is made before the canvas is handed over');
        assert.equal(local.worker, null);
        local.set({ still: true });
        assert.equal(page.calls.images, 8, 'drawn on the page');
        assert.match(warnings.at(-1), /drawing on the page instead of a worker: worker blocked/);
        // Fails after the hand-over: the canvas is the worker's, so no page fallback and no throw.
        let terminated = false;
        class Broken { postMessage() { throw new Error('clone failed'); } terminate() { terminated = true; } }
        const handed = fakeCanvas();
        handed.transferControlToOffscreen = () => ({});
        const gone = new Snowfall({ canvas: handed, count: 8, view, Worker: Broken });
        assert.equal(gone.worker, null); assert.equal(gone.paint, undefined); assert.equal(terminated, true);
        assert.doesNotThrow(() => { gone.set({ running: true }); gone.resize(); gone.dispose(); });
        assert.match(warnings.at(-1), /could not start; no snow/);
        // A worker that fails to load says what and where, not [object Event].
        class Loads { postMessage() {} terminate() {} }
        const ok = new Snowfall({ canvas: { transferControlToOffscreen: () => ({}) }, count: 8, view, Worker: Loads });
        ok.worker.onerror({ type: 'error' });
        assert.equal(warnings.at(-1), 'Snow worker failed: it could not be loaded (modules/snowfall.js)');
        ok.worker.onerror({ message: 'SyntaxError: x', filename: 'modules/snowfall.js', lineno: 7 });
        assert.equal(warnings.at(-1), 'Snow worker failed: SyntaxError: x (modules/snowfall.js:7)');
    } finally { console.warn = warn; }
});

test('a snow failure never stops the theme: the look applies and Automatic still schedules its date check', () => {
    const warn = console.warn; console.warn = () => {};
    try {
        const d = dom();
        class Throws { constructor() { throw new Error('no canvas for you'); } }
        const theme = new ThemeManager({ document: d.document, view: {}, setTimer: d.setTimer, clearTimer: d.clearTimer, now: () => local(2026, 11, 7), Snowfall: Throws });
        assert.doesNotThrow(() => theme.setConfig(schema.normalize({ theme: 'automatic' })));
        assert.equal(d.body.dataset.theme, 'christmas');
        assert.equal(d.headwear.hidden, false, 'the hat still shows');
        assert.equal(d.timers.length, 1, 'the midnight check is still scheduled');
        assert.equal(d.body.children.filter(child => child.id === 'theme-particles').length, 0, 'no orphan canvas');
        assert.equal(theme.particles, null);
    } finally { console.warn = warn; }
});

test('the theme manager runs the snow only while CSS shows it, re-checks on class changes, and keeps it still under reduced motion', () => {
    const d = dom(), sets = [];
    let display = 'none', observer, reduce = { matches: false, listeners: {}, addEventListener(name, fn) { this.listeners[name] = fn; }, removeEventListener(name) { delete this.listeners[name]; } };
    const view = { getComputedStyle: () => ({ display }), matchMedia: query => (assert.equal(query, '(prefers-reduced-motion: reduce)'), reduce),
        addEventListener() {}, removeEventListener() {},
        MutationObserver: class { constructor(fn) { this.fn = fn; observer = this; } observe(target, options) { this.options = options; } disconnect() { this.disconnected = true; } } };
    class FakeSnow { constructor({ count }) { this.flakes = { length: count }; } set(state) { sets.push(state); } resize() {} dispose() { this.disposed = true; } }
    const theme = new ThemeManager({ document: d.document, view, setTimer: d.setTimer, clearTimer: d.clearTimer, now: () => local(2026, 6, 1), Snowfall: FakeSnow });
    theme.setConfig(schema.normalize({ theme: 'christmas' }));
    assert.deepEqual(sets.at(-1), { running: false, still: false }, 'not full screen: not drawn');
    assert.deepEqual(observer.options.attributeFilter, ['class', 'data-theme-background']);
    display = 'block'; observer.fn();
    assert.deepEqual(sets.at(-1), { running: true, still: false }, 'full screen: falling');
    reduce.matches = true; reduce.listeners.change();
    assert.deepEqual(sets.at(-1), { running: true, still: true }, 'reduced motion: still');
    display = 'none'; observer.fn();
    assert.deepEqual(sets.at(-1), { running: false, still: false }, 'away, corner or hidden page: stopped');
    // The theme's stylesheet may hide it once loaded (the evening scene): checked again then.
    const link = d.head.children[0];
    assert.equal(typeof link.listeners.load, 'function');
    const snow = theme.snow;
    theme.setConfig(schema.normalize({ theme: 'standard' }));
    assert.equal(snow.disposed, true); assert.equal(observer.disconnected, true);
    assert.equal(reduce.listeners.change, undefined, 'listeners removed');
});

test('the snow layer exists only in the Christmas theme, whichever Christmas background shows', () => {
    const d = dom(), theme = manager(d);
    const layer = () => d.body.children.filter(child => child.id === 'theme-particles');
    theme.setConfig(schema.normalize({}));
    assert.equal(layer().length, 0, 'Standard has no snow layer');
    for (const backdrop of ['snow', 'flakes', 'scene']) {
        theme.setConfig(schema.normalize({ theme: 'christmas', christmasBackdrop: backdrop }));
        assert.equal(layer().length, 1, backdrop);
        assert.equal(d.body.dataset.themeBackground, backdrop);
    }
    theme.setConfig(schema.normalize({ theme: 'standard' }));
    assert.equal(layer().length, 0, 'switching back removes it');
    for (const { selectors } of rules(christmas)) for (const selector of selectors) assert.match(selector, /data-theme="christmas"/, 'the backdrop rules are scoped to the theme');
    // Snow falls over the night scene, not in the room by the tree.
    assert.ok(!rules(christmas).some(r => r.selectors.some(s => s.includes('[data-theme-background="snow"] #theme-particles'))));
});

test('Snowy night is the default Christmas background: the picture replaces the backdrop (Sofa\'s too), darkened for legibility, with no aurora', () => {
    const christmasTheme = themes.byId('christmas');
    const option = christmasTheme.options.find(o => o.id === 'background');
    assert.equal(option.default, 'snow');
    assert.deepEqual(option.choices.map(c => [c.id, c.name]), [['snow', 'Snowy night'], ['flakes', 'Falling snow'], ['scene', 'Snowy evening by the tree']]);
    assert.ok(christmasTheme.assets.includes('assets/christmas/night.webp'));
    assert.ok(fs.statSync('assets/christmas/night.webp').size < 150000, 'small enough for the TV');
    const night = rules(christmas).find(r => r.selectors.includes(':root body.fullscreen[data-theme="christmas"][data-theme-background="snow"]'));
    assert.match(night.body, /url\('\.\.\/assets\/christmas\/night\.webp'\) center \/ cover/);
    assert.match(night.body, /radial-gradient\([^;]*rgba\(4, 8, 18, 0\.42\)/, 'darker behind her');
    assert.match(night.body, /rgba\(4, 8, 18, 0\.62\)\)/, 'darker at the bottom, under the controls and captions');
    for (const pseudo of ['before', 'after'])
        assert.ok(rules(christmas).some(r => r.selectors.includes(`body.fullscreen[data-theme="christmas"][data-theme-background="snow"]::${pseudo}`) && /display:\s*none/.test(r.body)), pseudo);
    // Outranks Sofa's backdrops (:root[data-sofa-background=…] body.tv-fullscreen).
    assert.match(fs.readFileSync('sofa-backdrops.css', 'utf8'), /^:root\[data-sofa-background="[a-z-]+"\] body\.tv-fullscreen \{/m);
});

test('a hidden page (web mode) hides the snow; showing it again brings it back', () => {
    const d = dom();
    const classes = new Set();
    d.body.classList = { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) };
    let listener;
    d.document.hidden = true;
    d.document.addEventListener = (name, fn) => { if (name === 'visibilitychange') listener = fn; };
    d.document.removeEventListener = (name, fn) => { if (fn === listener) listener = null; };
    const theme = manager(d);
    assert.ok(classes.has('page-hidden'), 'hidden at start');
    d.document.hidden = false; listener();
    assert.ok(!classes.has('page-hidden'));
    theme.dispose();
    assert.equal(listener, null, 'disposed');
});

test('presence and Sofa\'s corner set body.away and body.tv-corner', () => {
    assert.match(fs.readFileSync('renderer.js', 'utf8'), /document\?\.body\?\.classList\.toggle\('away', value === 'away'\)/);
    assert.match(fs.readFileSync('modules/window-controls.js', 'utf8'), /classList\.toggle\('tv-corner',Boolean\(state\.tv&&!state\.fullscreen\)\)/);
});

test('headwear is decorative: above the rim only on the full screen, cropped by the circle in the small window', () => {
    assert.match(html, /<div id="theme-headwear" aria-hidden="true" hidden>/);
    const shadowAt = html.indexOf('id="theme-headwear-shadow"');
    assert.ok(shadowAt > html.indexOf('id="avatar-container"') && shadowAt < html.indexOf('id="theme-headwear"'), 'the shadow is clipped with the face');
    assert.ok(html.indexOf('themes.css') > html.indexOf('ambient-backdrop.css'));
    assert.ok(html.indexOf('lib/themes.js') < html.indexOf('lib/config-schema.js'));
    assert.ok(html.indexOf('modules/theme-manager.js') < html.indexOf('renderer.js'));
    assert.ok(html.indexOf('modules/snowfall.js') < html.indexOf('modules/theme-manager.js'), 'the snow before the theme manager that uses it');
    const layer = rules(base).find(r => r.selectors.includes('#theme-headwear'));
    assert.match(layer.body, /pointer-events:\s*none/);
    assert.match(layer.body, /clip-path:\s*circle\(50%/);
    assert.match(layer.body, /z-index:\s*9;/, 'beneath the waveform rim (z-index 10) in the small window');
    const full = rules(base).find(r => r.selectors.includes('body.fullscreen #theme-headwear'));
    assert.match(full.body, /clip-path:\s*none/);
    assert.match(full.body, /scale\(var\(--avatar-scale, 1\)\)/);
    assert.ok(rules(base).some(r => r.selectors.includes('#circle:not(.avatar-active) ~ #theme-headwear') && /display:\s*none/.test(r.body)), 'no hat without a face');
});

test('the Christmas scene replaces the backdrop (Sofa\'s too), with no snow in the room and no aurora over it', () => {
    const scene = rules(christmas).find(r => r.selectors.includes(':root body.fullscreen[data-theme="christmas"][data-theme-background="scene"]'));
    assert.match(scene.body, /url\('\.\.\/assets\/christmas\/evening\.jpg'\)/);
    assert.ok(rules(christmas).some(r => r.selectors.includes('body[data-theme="christmas"][data-theme-background="scene"] #theme-particles') && /display:\s*none/.test(r.body)));
    for (const pseudo of ['before', 'after'])
        assert.ok(rules(christmas).some(r => r.selectors.includes(`body.fullscreen[data-theme="christmas"][data-theme-background="scene"]::${pseudo}`) && /display:\s*none/.test(r.body)), pseudo);
    for (const { selectors } of rules(christmas)) for (const selector of selectors) assert.match(selector, /data-theme="christmas"/, 'scoped to the theme');
});

test('web mode serves every theme file', () => {
    const server = fs.readFileSync('lib/web-server.js', 'utf8');
    assert.match(server, /'lib\/themes\.js', 'modules\/snowfall\.js', 'modules\/theme-manager\.js', 'themes\.css', \.\.\.require\('\.\/themes'\)\.files\(\)/);
    assert.match(server, /'\.webp': 'image\/webp'/);
});

test('Settings → Appearance: Theme from the registry, its options shown only with their theme, saved per change on the TV', () => {
    const appearance = settings.slice(settings.indexOf('id="sec-appearance"'), settings.indexOf('id="sec-questions"'));
    assert.ok(appearance.includes('<select id="theme" data-title="Theme"></select>') && appearance.includes('<div id="theme-options"></div>'));
    assert.ok(settings.indexOf('lib/themes.js') < settings.indexOf('settings.js"'));
    const tv = fs.readFileSync('modules/settings-tv.js', 'utf8');
    assert.match(tv, /theme: 'THEME', \.\.\.Object\.fromEntries\(\(window\.NodieThemes\?\.options\(\) \|\| \[\]\)\.map\(option => \[option\.alias, option\.key\]\)\)/);
    const desktop = fs.readFileSync('settings.js', 'utf8');
    assert.match(desktop, /THEME: el\('theme'\)\.value, \.\.\.Object\.fromEntries\(themes\.options\(\)/);
    assert.equal(themes.label('standard'), '');
    assert.equal(themes.label('christmas', local(2026, 6, 1)), 'Christmas');
    assert.equal(themes.label('automatic', local(2026, 11, 7)), 'Christmas (auto)');
    assert.equal(themes.label('automatic', local(2026, 6, 1)), '');
    assert.equal(copy.listStatus({ faceOn: true, theme: 'Christmas (auto)' }).appearance, 'Face on · Christmas (auto)');
    assert.equal(copy.listStatus({ faceOn: true, theme: '' }).appearance, 'Face on');
    assert.equal(copy.listStatus({ faceOn: false, theme: 'Christmas' }).appearance, 'Hidden');
});

test('a theme\'s options show while it shows: chosen, or Automatic in its season, and never before the config loads', () => {
    assert.deepEqual(themes.optionsShown('christmas', local(2026, 6, 1)), ['christmasBackdrop']);
    assert.deepEqual(themes.optionsShown('automatic', local(2026, 11, 7)), ['christmasBackdrop']);
    assert.deepEqual(themes.optionsShown('automatic', local(2026, 6, 1)), [], 'Automatic outside December shows Standard, which has none');
    assert.deepEqual(themes.optionsShown('standard', local(2026, 11, 7)), []);
    // The rows settings.js builds, run against a small stand-in for the page.
    const source = fs.readFileSync('settings.js', 'utf8');
    const block = source.slice(source.indexOf('/* Theme:'), source.indexOf('/* YouTube channels'));
    const node = (tag, props = {}) => {
        const n = { tag, children: [], dataset: {}, listeners: {}, hidden: false, ...props };
        n.append = (...kids) => n.children.push(...kids);
        n.addEventListener = (type, fn) => { (n.listeners[type] ||= []).push(fn); };
        n.dispatch = type => (n.listeners[type] || []).forEach(fn => fn());
        return n;
    };
    for (const [now, choice, shown] of [[local(2026, 11, 7), 'automatic', true], [local(2026, 6, 1), 'automatic', false], [local(2026, 6, 1), 'christmas', true], [local(2026, 11, 7), 'standard', false]]) {
        const page = { theme: node('select', { value: 'standard' }), 'theme-options': node('div') };
        const make = (tag, props = {}, ...kids) => { const n = node(tag, props); n.append(...kids); return n; };
        const context = { el: id => page[id], make, window: { NodieThemes: { ...themes, optionsShown: c => themes.optionsShown(c, now) } } };
        vm.runInNewContext(`${block}; this.themeOptionRows = themeOptionRows;`, context);
        const row = page['theme-options'].children[0];
        assert.equal(row.dataset.themeOption, 'christmasBackdrop');
        assert.equal(row.hidden, true, 'hidden until the config says which theme is chosen');
        assert.deepEqual(row.children[1].children.map(option => option.value), ['snow', 'flakes', 'scene']);
        // load() sets the Theme and calls themeOptionRows(); the remote's chooser fires change.
        page.theme.value = choice; context.themeOptionRows();
        assert.equal(row.hidden, !shown, `${choice} on ${now.toDateString()}`);
        page.theme.value = 'standard'; page.theme.dispatch('change');
        assert.equal(row.hidden, true, 'Standard hides it again');
        page.theme.value = choice; page.theme.dispatch('nodie-reverted');
        assert.equal(row.hidden, !shown, 'a Theme put back after a failed save shows its rows again');
    }
    // display:flex on .setting-row must not show a hidden row (the TV skips hidden controls, so it would be shown but unreachable).
    assert.match(fs.readFileSync('settings.css', 'utf8'), /\.setting-row\[hidden\] \{ display: none; \}/);
});
