'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { ChristmasMode, isActive, nextCheck, hatPose, flakes, lookOnlyChange, HAT_TRACKS, FLAKES } = require('../../modules/christmas-mode');
const schema = require('../../lib/config-schema');
const copy = require('../../modules/settings-copy');

const css = fs.readFileSync('christmas.css', 'utf8');
const html = fs.readFileSync('index.html', 'utf8');
const settings = fs.readFileSync('settings.html', 'utf8');
const local = (...args) => new Date(...args);

test('Automatic is on from the first to the last moment of December, by the local calendar', () => {
    assert.equal(isActive('auto', local(2026, 10, 30, 23, 59, 59)), false);
    assert.equal(isActive('auto', local(2026, 11, 1, 0, 0, 0)), true);
    assert.equal(isActive('auto', local(2026, 11, 25, 12)), true);
    assert.equal(isActive('auto', local(2026, 11, 31, 23, 59, 59)), true);
    assert.equal(isActive('auto', local(2027, 0, 1, 0, 0, 0)), false);
    assert.equal(isActive('auto', local(2027, 6, 1)), false);
});

test('On is always on and Off (or anything unknown) is always off', () => {
    for (const date of [local(2026, 5, 1), local(2026, 11, 24)]) {
        assert.equal(isActive('on', date), true);
        assert.equal(isActive('off', date), false);
        assert.equal(isActive('yes', date), false);
        assert.equal(isActive(undefined, date), false);
    }
});

test('Automatic re-checks at the next local midnight, and at least hourly', () => {
    assert.equal(nextCheck(local(2026, 10, 30, 23, 59, 0)), 61000);
    assert.equal(nextCheck(local(2026, 11, 7, 9, 0, 0)), 3600000);
    assert.ok(nextCheck(local(2026, 11, 31, 23, 59, 59, 999)) >= 1000);
});

test('the setting is validated, stored under its alias and defaults to off with snow', () => {
    assert.equal(schema.aliases.CHRISTMAS_MODE, 'christmasMode');
    assert.equal(schema.aliases.CHRISTMAS_BACKDROP, 'christmasBackdrop');
    const defaults = schema.normalize({});
    assert.equal(defaults.CHRISTMAS_MODE, 'off');
    assert.equal(defaults.CHRISTMAS_BACKDROP, 'snow');
    assert.equal(schema.normalize({ christmasMode: 'auto', christmasBackdrop: 'scene' }).CHRISTMAS_MODE, 'auto');
    assert.equal(schema.normalize({ christmasMode: 'auto', christmasBackdrop: 'scene' }).CHRISTMAS_BACKDROP, 'scene');
    assert.equal(schema.normalize({ christmasMode: 'always' }).CHRISTMAS_MODE, 'off');
    for (const mode of ['off', 'on', 'auto']) assert.doesNotThrow(() => schema.validateSettingsPatch({ CHRISTMAS_MODE: mode }));
    assert.throws(() => schema.validateSettingsPatch({ CHRISTMAS_MODE: true }), /Christmas/);
    assert.throws(() => schema.validateSettingsPatch({ CHRISTMAS_MODE: 'december' }), /Christmas/);
    assert.throws(() => schema.validateSettingsPatch({ CHRISTMAS_BACKDROP: 'url(x)' }), /Christmas/);
});

test('only a Christmas look change skips the restart of the microphone and conversation', () => {
    const base = schema.normalize({ christmasMode: 'off', voiceModel: 'a' });
    assert.equal(lookOnlyChange(base, { ...base, CHRISTMAS_MODE: 'on' }), true);
    assert.equal(lookOnlyChange(base, { ...base, CHRISTMAS_BACKDROP: 'scene' }), true);
    assert.equal(lookOnlyChange(base, { ...base, CHRISTMAS_MODE: 'on', VOICE_MODEL: 'b' }), false);
    assert.equal(lookOnlyChange(base, { ...base }), false, 'nothing changed: keep the existing behaviour');
    assert.equal(lookOnlyChange(undefined, base), false);
});

/** A small DOM: enough elements and class lists for ChristmasMode. */
function dom() {
    const make = (tag = 'div') => {
        const node = { tag, children: [], hidden: false, style: {}, attributes: {}, listeners: {}, classes: new Set(),
            append(...kids) { this.children.push(...kids); }, prepend(kid) { this.children.unshift(kid); kid.parent = this; },
            remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.removed = true; },
            setAttribute(name, value) { this.attributes[name] = value; },
            addEventListener(name, fn) { this.listeners[name] = fn; }, removeEventListener(name) { delete this.listeners[name]; } };
        node.classList = { toggle: (name, on) => (on ? node.classes.add(name) : node.classes.delete(name)), contains: name => node.classes.has(name) };
        return node;
    };
    const body = make('body'), hat = make(), hatMotion = make(), shadow = make(), idle = make('video');
    let frame = null;
    idle.src = 'assets/avatars/nodie-look-right.mp4'; idle.style.opacity = '1';
    idle.requestVideoFrameCallback = fn => { frame = fn; };
    const document = { body, createElement: make, getElementById: id => ({ 'christmas-hat': hat, 'avatar-idle': idle })[id] || null, querySelectorAll: () => [hatMotion, shadow] };
    const timers = [];
    return { document, body, hat, hatMotion, shadow, idle, timers, presentFrame: mediaTime => { const fn = frame; frame = null; fn?.(0, { mediaTime }); },
        setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} };
}

test('On shows the hat and its shadow and makes one container of 30–60 snowflakes', () => {
    const d = dom();
    const mode = new ChristmasMode({ document: d.document, setTimer: d.setTimer, clearTimer: d.clearTimer, now: () => local(2026, 6, 1) });
    mode.setConfig({ CHRISTMAS_MODE: 'off' });
    assert.equal(d.body.classList.contains('christmas'), false);
    assert.equal(d.body.children.length, 0);
    mode.setConfig({ CHRISTMAS_MODE: 'on' });
    assert.equal(d.body.classList.contains('christmas'), true);
    assert.equal(d.hat.hidden, false); assert.equal(d.shadow.hidden, false);
    const snow = d.body.children[0];
    assert.equal(snow.id, 'christmas-snow');
    assert.ok(FLAKES >= 30 && FLAKES <= 60);
    assert.equal(snow.children.length, FLAKES);
    mode.setConfig({ CHRISTMAS_MODE: 'on', CHRISTMAS_BACKDROP: 'scene' });
    assert.equal(d.body.children.length, 1, 'no second container');
    assert.equal(d.body.classList.contains('christmas-scene'), true);
    mode.setConfig({ CHRISTMAS_MODE: 'off', CHRISTMAS_BACKDROP: 'scene' });
    assert.equal(d.body.classList.contains('christmas'), false);
    assert.equal(d.body.classList.contains('christmas-scene'), false);
    assert.equal(d.hat.hidden, true); assert.equal(d.shadow.hidden, true);
    assert.equal(snow.removed, true);
});

test('Automatic switches itself on at midnight on 1 December without a restart', () => {
    const d = dom();
    let now = local(2026, 10, 30, 23, 59, 30);
    const mode = new ChristmasMode({ document: d.document, setTimer: d.setTimer, clearTimer: d.clearTimer, now: () => now });
    mode.setConfig({ CHRISTMAS_MODE: 'auto' });
    assert.equal(d.body.classList.contains('christmas'), false);
    assert.equal(d.timers.at(-1).ms, 31000);
    now = local(2026, 11, 1, 0, 0, 1);
    d.timers.at(-1).fn();
    assert.equal(d.body.classList.contains('christmas'), true);
    now = local(2027, 0, 1, 0, 0, 1);
    d.timers.at(-1).fn();
    assert.equal(d.body.classList.contains('christmas'), false);
    const scheduled = d.timers.length;
    mode.setConfig({ CHRISTMAS_MODE: 'on' });
    assert.equal(d.timers.length, scheduled, 'On and Off need no date checks');
});

test('the hat follows the head during a glance and rests when the idle clip is hidden or paused', () => {
    const d = dom();
    const mode = new ChristmasMode({ document: d.document, setTimer: d.setTimer, clearTimer: d.clearTimer });
    mode.setConfig({ CHRISTMAS_MODE: 'on' });
    d.presentFrame(36 / 25);
    assert.match(d.shadow.style.transform, /^translate\(-1\.\d\d%, -0\.\d\d%\) rotate\(/);
    assert.equal(d.hatMotion.style.transform, d.shadow.style.transform, 'hat and shadow move together');
    assert.equal(d.shadow.style.transition, 'none');
    d.idle.style.opacity = '0';
    d.presentFrame(36 / 25);
    assert.equal(d.shadow.style.transform, '');
    d.idle.style.opacity = '1';
    d.presentFrame(36 / 25);
    d.idle.listeners.pause();
    assert.equal(d.shadow.style.transform, '');
    assert.match(d.shadow.style.transition, /160ms/);
    mode.setConfig({ CHRISTMAS_MODE: 'off' });
    d.presentFrame(36 / 25);
    assert.equal(d.shadow.style.transform, '', 'no tracking once Christmas is off');
});

test('the head track is small, starts and ends at rest, and blink-only clips do not move the hat', () => {
    assert.deepEqual(Object.keys(HAT_TRACKS).sort(), ['nodie-head-tilt', 'nodie-look-left', 'nodie-look-right']);
    for (const [clip, track] of Object.entries(HAT_TRACKS)) {
        for (const [x, y, roll] of track) { assert.ok(Math.abs(x) < 2 && Math.abs(y) < 1 && Math.abs(roll) < 1.8, clip); }
        for (const value of [...track[0], ...track.at(-1)]) assert.ok(Math.abs(value) <= 0.05, `${clip} rests at its ends`);
    }
    assert.deepEqual(hatPose('nodie-idle-blink', 2), [0, 0, 0]);
    assert.deepEqual(hatPose('nodie-look-left', NaN), [0, 0, 0]);
    const mid = hatPose('nodie-look-left', 1.5);
    assert.ok(mid[0] > 0.5, 'a look to the left moves the hat with the head');
});

test('snowflakes vary in size, speed, sway and brightness, and nearer flakes fall faster', () => {
    let seed = 7;
    const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
    const list = flakes(48, random);
    const spread = key => Math.max(...list.map(f => f[key])) - Math.min(...list.map(f => f[key]));
    assert.ok(spread('size') > 0.4 && spread('duration') > 8 && spread('sway') > 1 && spread('opacity') > 0.3);
    for (const flake of list) {
        assert.ok(flake.x >= 0 && flake.x <= 100);
        assert.ok(flake.delay <= 0 && flake.delay >= -flake.duration, 'already falling when it appears');
        assert.ok(flake.opacity <= 0.85, 'subtle');
    }
    const big = list.reduce((a, b) => (b.size > a.size ? b : a)), small = list.reduce((a, b) => (b.size < a.size ? b : a));
    assert.ok(big.duration < small.duration);
});

const rules = () => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}@]+)\{([^{}]*)\}/g)].map(m => ({ selectors: m[1].split(',').map(s => s.trim()), body: m[2] }));

test('snow only animates transform, and is shown only full screen, here, outside the corner, without reduced motion and not indoors in the scene', () => {
    for (const frames of css.match(/@keyframes[^{]+\{[\s\S]*?\n\}/g)) {
        const properties = [...frames.matchAll(/\{\s*([a-z-]+)\s*:/g)].map(m => m[1]);
        assert.deepEqual([...new Set(properties)], ['transform'], frames);
    }
    const hidden = rules().find(r => r.selectors.includes('#christmas-snow'));
    assert.match(hidden.body, /display:\s*none/);
    assert.match(hidden.body, /pointer-events:\s*none/);
    const shown = rules().filter(r => /display:\s*block/.test(r.body) && r.selectors.some(s => s.endsWith('#christmas-snow')));
    assert.deepEqual(shown.map(r => r.selectors).flat(), ['body.christmas.fullscreen:not(.away):not(.tv-corner):not(.christmas-scene) #christmas-snow']);
    assert.match(css, /@media \(prefers-reduced-motion: no-preference\) \{\s*body\.christmas\.fullscreen:not\(\.away\):not\(\.tv-corner\):not\(\.christmas-scene\) #christmas-snow \{ display: block; \}\s*\}/);
});

test('presence and Sofa\'s corner set body.away and body.tv-corner (shared with the ambient backdrop)', () => {
    const renderer = fs.readFileSync('renderer.js', 'utf8');
    assert.match(renderer, /document\?\.body\?\.classList\.toggle\('away', value === 'away'\)/);
    const classes = new Set();
    const body = { classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) }, style: { setProperty() {} } };
    const button = () => ({ hidden: false, title: '', setAttribute() {}, addEventListener() {}, querySelector: () => ({ setAttribute() {} }) });
    let update;
    const window = { nodie: { windowAction: () => ({ then: fn => { update = fn; return { catch() {} }; } }), onWindowMode: fn => { update = fn; } }, addEventListener() {} };
    new Function('window', 'document', 'innerWidth', 'innerHeight', 'addEventListener', fs.readFileSync('modules/window-controls.js', 'utf8'))(window, { body, getElementById: button }, 1920, 1080, () => {});
    update({ tv: true, fullscreen: true }); assert.ok(classes.has('fullscreen') && !classes.has('tv-corner'));
    update({ tv: true, fullscreen: false }); assert.ok(classes.has('tv-corner'));
    update({ tv: false, fullscreen: true }); assert.ok(!classes.has('tv-corner'));
});

test('the hat is a decorative layer: above the rim only on the full screen, cropped by the circle in the small window', () => {
    assert.match(html, /<div id="christmas-hat" aria-hidden="true" hidden>/);
    assert.ok(html.indexOf('id="christmas-hat-shadow"') > html.indexOf('id="avatar-container"') && html.indexOf('id="christmas-hat-shadow"') < html.indexOf('id="christmas-hat"'), 'the shadow is clipped with the face');
    assert.ok(html.indexOf('christmas.css') > html.indexOf('sofa-backdrops.css'));
    assert.ok(html.indexOf('modules/christmas-mode.js') < html.indexOf('renderer.js'));
    const hat = rules().find(r => r.selectors.includes('#christmas-hat'));
    assert.match(hat.body, /pointer-events:\s*none/);
    assert.match(hat.body, /clip-path:\s*circle\(50%/);
    assert.match(hat.body, /z-index:\s*9;/, 'beneath the waveform rim (z-index 10) in the small window');
    const full = rules().find(r => r.selectors.includes('body.fullscreen #christmas-hat'));
    assert.match(full.body, /clip-path:\s*none/);
    assert.match(full.body, /scale\(var\(--avatar-scale, 1\)\)/, 'scales with the face');
    assert.ok(rules().some(r => r.selectors.includes('#circle:not(.avatar-active) ~ #christmas-hat') && /display:\s*none/.test(r.body)), 'no hat without a face');
    for (const file of ['assets/christmas/hat.webp', 'assets/christmas/hat-shadow.webp', 'assets/christmas/evening.jpg']) assert.ok(fs.statSync(file).size < 200000, file);
});

test('the Christmas scene outranks Sofa\'s backdrop only while it is chosen', () => {
    const scene = rules().find(r => r.selectors.includes(':root body.fullscreen.christmas.christmas-scene'));
    assert.match(scene.body, /assets\/christmas\/evening\.jpg/);
});

test('the ambient aurora does not draw over the Christmas scene, and is loaded before it', () => {
    for (const pseudo of ['before', 'after'])
        assert.ok(rules().some(r => r.selectors.includes(`body.fullscreen.christmas.christmas-scene::${pseudo}`) && /display:\s*none/.test(r.body)), pseudo);
    assert.ok(html.indexOf('ambient-backdrop.css') < html.indexOf('christmas.css'));
    const ambient = fs.readFileSync('ambient-backdrop.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(ambient, /::(before|after)[^{]*\{[^}]*display:\s*(block|flex|inline)/, 'nothing re-shows the aurora with higher specificity');
});

test('Settings → Appearance offers Off, On and Automatic, saved one change at a time on the TV', () => {
    const options = select => [...settings.match(new RegExp(`<select id="${select}"[\\s\\S]*?</select>`))[0].matchAll(/value="([a-z]+)"/g)].map(m => m[1]);
    const appearance = settings.slice(settings.indexOf('id="sec-appearance"'), settings.indexOf('id="sec-voices"'));
    assert.ok(appearance.includes('id="christmasMode"') && appearance.includes('id="christmasBackdrop"'));
    assert.deepEqual(options('christmasMode'), ['off', 'on', 'auto']);
    assert.deepEqual(options('christmasBackdrop'), ['snow', 'scene']);
    const tv = fs.readFileSync('modules/settings-tv.js', 'utf8');
    assert.match(tv, /christmasMode: 'CHRISTMAS_MODE', christmasBackdrop: 'CHRISTMAS_BACKDROP'/);
    const desktop = fs.readFileSync('settings.js', 'utf8');
    assert.match(desktop, /CHRISTMAS_MODE: el\('christmasMode'\)\.value, CHRISTMAS_BACKDROP: el\('christmasBackdrop'\)\.value/);
    assert.equal(copy.listStatus({ faceOn: true, christmas: 'on' }).appearance, 'Face on · Christmas');
    assert.equal(copy.listStatus({ faceOn: true, christmas: 'auto' }).appearance, 'Face on · Christmas (auto)');
    assert.equal(copy.listStatus({ faceOn: true, christmas: 'off' }).appearance, 'Face on');
    assert.equal(copy.listStatus({ faceOn: false, christmas: 'on' }).appearance, 'Hidden');
});
