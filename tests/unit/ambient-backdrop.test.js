'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const css = fs.readFileSync('ambient-backdrop.css', 'utf8');

test('the ambient backdrop is loaded after Sofa\'s backdrops so it can read their colours', () => {
    const html = fs.readFileSync('index.html', 'utf8');
    assert.ok(html.indexOf('sofa-backdrops.css') < html.indexOf('ambient-backdrop.css'));
});

test('it only appears in full screen and only animates transform (no repaint per frame)', () => {
    for (const rule of css.match(/^[^@\s/*][^{]*\{/gm)) if (/::(before|after)/.test(rule)) assert.match(rule, /body\.(tv-)?fullscreen/, rule);
    for (const frames of css.match(/@keyframes[^{]+\{([\s\S]*?\n)\}/g)) {
        const properties = [...frames.matchAll(/\{\s*([a-z-]+)\s*:/g)].map(m => m[1]);
        assert.deepEqual([...new Set(properties)], ['transform'], frames);
    }
});

test('Sofa pictures stay still and reduced motion switches it off', () => {
    const { SOFA_PICTURES } = require('../../lib/sofa-appearance');
    for (const picture of SOFA_PICTURES) assert.match(css, new RegExp(`data-sofa-background="${picture}"\\] body\\.tv-fullscreen::before`), picture);
    assert.match(css, /prefers-reduced-motion: reduce\)\s*\{\s*body\.fullscreen::before,\s*body\.fullscreen::after\s*\{\s*animation: none;/);
});
