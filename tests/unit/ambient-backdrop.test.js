'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const css = fs.readFileSync('ambient-backdrop.css', 'utf8');
const rules = () => [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}@]+)\{([^{}]*)\}/g)].map(m => ({ selectors: m[1].split(',').map(s => s.trim()).filter(Boolean), body: m[2] }));

test('the ambient backdrop is loaded after Sofa\'s backdrops so it can read their colours', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    assert.ok(html.indexOf('sofa-backdrops.css') < html.indexOf('ambient-backdrop.css'));
});

test('every pseudo-element selector is scoped to full screen', () => {
    for (const { selectors } of rules()) for (const selector of selectors)
        if (/::(before|after)/.test(selector)) assert.match(selector, /body\.(tv-)?fullscreen/, selector);
});

test('keyframes only animate transform (no repaint per frame)', () => {
    for (const frames of css.match(/@keyframes[^{]+\{([\s\S]*?\n)\}/g)) {
        const properties = [...frames.matchAll(/\{\s*([a-z-]+)\s*:/g)].map(m => m[1]);
        assert.deepEqual([...new Set(properties)], ['transform'], frames);
    }
});

test('hidden while away and in Sofa\'s screen-in-screen corner', () => {
    for (const state of ['away', 'tv-corner']) for (const pseudo of ['before', 'after'])
        assert.ok(rules().some(r => r.selectors.includes(`body.fullscreen.${state}::${pseudo}`) && /display:\s*none/.test(r.body)), `${state} ${pseudo}`);
    const renderer = fs.readFileSync('renderer.js', 'utf8');
    assert.match(renderer, /document\?\.body\?\.classList\.toggle\('away', value === 'away'\)/);
    const controls = fs.readFileSync('modules/window-controls.js', 'utf8');
    assert.match(controls, /classList\.toggle\('tv-corner',Boolean\(state\.tv&&!state\.fullscreen\)\)/);
});

test('window controls mark the corner only for a TV window that is not full screen', () => {
    const classes = new Set();
    const body = { classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) }, style: { setProperty() {} } };
    const button = () => ({ hidden: false, title: '', setAttribute() {}, addEventListener() {}, querySelector: () => ({ setAttribute() {} }) });
    let update;
    const window = { nodie: { windowAction: () => ({ then: fn => { update = fn; return { catch() {} }; } }), onWindowMode: fn => { update = fn; } }, addEventListener() {} };
    const source = fs.readFileSync('modules/window-controls.js', 'utf8');
    new Function('window', 'document', 'innerWidth', 'innerHeight', 'addEventListener', source)(window, { body, getElementById: button }, 1920, 1080, () => {});
    assert.equal(typeof update, 'function', 'window controls register a state handler');
    update({ tv: true, fullscreen: true }); assert.ok(classes.has('fullscreen') && !classes.has('tv-corner'));
    update({ tv: true, fullscreen: false }); assert.ok(classes.has('tv-corner'));
    update({ tv: false, fullscreen: true }); assert.ok(!classes.has('tv-corner'));
});

test('Sofa pictures stay still and reduced motion switches it off', () => {
    const { SOFA_PICTURES } = require('../../lib/sofa-appearance');
    for (const picture of SOFA_PICTURES) assert.match(css, new RegExp(`data-sofa-background="${picture}"\\] body\\.tv-fullscreen::before`), picture);
    assert.match(css, /prefers-reduced-motion: reduce\)\s*\{\s*body\.fullscreen::before,\s*body\.fullscreen::after\s*\{\s*animation: none;/);
});
