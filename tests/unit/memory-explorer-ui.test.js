/**
 * Memory explorer, Settings side (modules/memory-explorer.js): navigation, breadcrumbs, pagination
 * and Back, drawn into a small fake DOM (jsdom is not a dependency, and CI has no browser).
 * Plus the wiring in settings.html / settings.js / settings-tv.js / preload.js. Sample data is invented.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createController, render, isBackKey } = require('../../modules/memory-explorer');

/** Just enough DOM for render(): elements, text, classes, clicks, focus and class selectors. */
function fakeDocument() {
    const doc = { activeElement: null };
    class Element {
        constructor(tag) { Object.assign(this, { tagName: tag.toUpperCase(), children: [], dataset: {}, listeners: {}, hidden: false, className: '', ownerDocument: doc, parent: null, _text: '' }); }
        get textContent() { return this._text + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
        set textContent(value) { this._text = String(value); this.children = []; }
        append(...nodes) { for (const node of nodes) { if (typeof node === 'object') node.parent = this; this.children.push(node); } }
        replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
        setAttribute(name, value) { this[name] = value; }
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
        click() { for (const fn of this.listeners.click || []) fn({ type: 'click' }); }
        focus() { doc.activeElement = this; }
        *all() { for (const child of this.children) if (typeof child === 'object') { yield child; yield* child.all(); } }
        querySelectorAll(selector) {
            const [tag, cls] = selector.startsWith('.') ? [null, selector.slice(1)] : [selector.toUpperCase(), null];
            return [...this.all()].filter(node => (tag ? node.tagName === tag : node.className.split(' ').includes(cls)));
        }
        querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    }
    doc.createElement = tag => new Element(tag);
    return doc;
}

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const people = (from, count, total) => ({ status: 'ok', page: Math.floor((from - 1) / 20), pageSize: 20, total, from, to: from + count - 1, hasMore: from + count - 1 < total, items: Array.from({ length: count }, (_, i) => ({ id: from + i, name: `Person ${from + i}`, kind: 'Person', about: 'Sample', ago: '2 days ago' })) });
const ALEX = {
    status: 'ok', id: 3, name: 'Person 3', kind: 'Person', facts: [{ label: 'Favourite colour', text: 'Green' }], addedAgo: '1 month ago', updatedAgo: '1 day ago',
    groups: [
        { type: 'HAS_PET', outgoing: true, total: 1, heading: 'Has pet', items: [{ id: 90, name: 'Rex', kind: 'Animal' }] },
        { type: 'LIKES_FILM', outgoing: true, total: 7, heading: 'Likes film', items: [1, 2, 3, 4, 5].map(i => ({ id: 200 + i, name: `Film ${i}`, kind: 'Film' })) }
    ]
};
const REX = { status: 'ok', id: 90, name: 'Rex', kind: 'Animal', facts: [], groups: [{ type: 'HAS_PET', outgoing: false, total: 1, heading: 'Has pet Rex', items: [{ id: 3, name: 'Person 3', kind: 'Person' }] }] };

function harness({ tv = false } = {}) {
    const calls = [];
    const api = {
        async memoryList(label, page) { calls.push(['list', label, page]); return page === 0 ? people(1, 20, 27) : people(21, 7, 27); },
        async memoryEntity(id) { calls.push(['entity', id]); return id === 3 ? ALEX : id === 90 ? REX : { status: 'missing', reason: "Nodie doesn't remember this any more." }; },
        async memoryRelated(id, type, outgoing, page) { calls.push(['related', id, type, outgoing, page]); return { ...people(1, 7, 7), items: [1, 2, 3, 4, 5, 6, 7].map(i => ({ id: 200 + i, name: `Film ${i}`, kind: 'Film' })) }; }
    };
    const doc = fakeDocument(), box = doc.createElement('div');
    const controller = createController({ api, onChange: (_view, { focus }) => render(box, controller, { doc, tv, focus }) });
    const settle = () => new Promise(r => setImmediate(r));
    const rows = () => box.querySelectorAll('.memory-row');
    const row = name => rows().find(node => node.textContent.startsWith(name));
    const crumbs = () => box.querySelector('.memory-crumbs').children.filter(c => typeof c === 'object' && c.className !== 'memory-crumb-sep').map(c => c.textContent);
    return { calls, doc, box, controller, settle, rows, row, crumbs, api };
}

test('a kind opens its memories; a memory opens its page; a link opens the next memory; breadcrumbs follow', async () => {
    const h = harness();
    assert.equal(h.controller.depth, 0);
    h.controller.openKind('Person', 'People'); await h.settle();
    assert.equal(h.box.hidden, false);
    assert.deepEqual(h.crumbs(), ['Memory', 'People']);
    assert.equal(h.rows().length, 21, '20 people and Next');
    assert.equal(h.doc.activeElement, h.rows()[0], 'the first row takes focus');
    assert.match(h.rows()[0].textContent, /^Person 1Sample · updated 2 days ago$/);
    h.row('Person 3').click(); await h.settle();
    assert.deepEqual(h.crumbs(), ['Memory', 'People', 'Person 3']);
    assert.equal(h.box.querySelector('dt').textContent, 'Favourite colour');
    assert.deepEqual(h.box.querySelectorAll('h4').map(n => n.textContent), ['Has pet', 'Likes film (7)']);
    h.row('Rex').click(); await h.settle();
    assert.deepEqual(h.crumbs(), ['Memory', 'People', 'Person 3', 'Rex']);
    assert.match(h.box.textContent, /Nothing else noted about Rex\./);
    assert.deepEqual(h.box.querySelectorAll('h4').map(n => n.textContent), ['Has pet Rex']);
    assert.deepEqual(h.calls, [['list', 'Person', 0], ['entity', 3], ['entity', 90]]);
});

test('"See all" opens one kind of link, and Back returns to the same row each time without asking again', async () => {
    const h = harness();
    h.controller.openKind('Person', 'People'); await h.settle();
    h.row('Person 3').click(); await h.settle();
    const seeAll = h.row('See all 7');
    assert.ok(seeAll, 'more links than shown: See all');
    seeAll.click(); await h.settle();
    assert.deepEqual(h.crumbs(), ['Memory', 'People', 'Person 3', 'Likes film']);
    assert.equal(h.rows().length, 7);
    assert.deepEqual(h.calls.at(-1), ['related', 3, 'LIKES_FILM', true, 0]);
    const asked = h.calls.length;
    assert.equal(h.controller.back(), true);
    assert.equal(h.doc.activeElement.textContent.startsWith('See all 7'), true, 'focus returns to See all');
    assert.equal(h.controller.back(), true);
    assert.equal(h.doc.activeElement.textContent.startsWith('Person 3'), true, 'focus returns to the person');
    assert.deepEqual(h.crumbs(), ['Memory', 'People']);
    assert.equal(h.calls.length, asked, 'going back uses what was already read');
    assert.equal(h.controller.back(), true);
    assert.equal(h.box.hidden, true, 'back at Memory: the overview shows again');
    assert.equal(h.controller.back(), false, 'nothing above Memory: the section itself handles Back');
});

test('pagination: Next and Previous 20, with where you are', async () => {
    const h = harness();
    h.controller.openKind('Person', 'People'); await h.settle();
    assert.match(h.box.querySelector('.memory-pager').textContent, /^1–20 of 27Next 20$/);
    h.row('Next 20').click(); await h.settle();
    assert.deepEqual(h.calls.at(-1), ['list', 'Person', 1]);
    assert.equal(h.rows().length, 8, '7 people and Previous');
    assert.match(h.box.querySelector('.memory-pager').textContent, /^Previous 2021–27 of 27$/);
    assert.equal(h.controller.page(1), false, 'no page after the last');
    h.row('Previous 20').click(); await h.settle();
    assert.deepEqual(h.calls.at(-1), ['list', 'Person', 0]);
    assert.equal(h.controller.page(-1), false, 'no page before the first');
});

test('breadcrumbs go back to any level on the desktop; on the TV they are text and Back is the remote\'s', async () => {
    const h = harness();
    h.controller.openKind('Person', 'People'); await h.settle();
    h.row('Person 3').click(); await h.settle();
    h.row('Rex').click(); await h.settle();
    const people = h.box.querySelector('.memory-crumbs').children.find(c => c.textContent === 'People');
    assert.equal(people.tagName, 'BUTTON');
    people.click(); await h.settle();
    assert.deepEqual(h.crumbs(), ['Memory', 'People']);
    assert.ok(h.box.querySelector('.memory-back'), 'desktop has a Back button');
    h.box.querySelector('.memory-back').click();
    assert.equal(h.controller.depth, 0);

    const tv = harness({ tv: true });
    tv.controller.openKind('Person', 'People'); await tv.settle();
    tv.row('Person 3').click(); await tv.settle();
    assert.equal(tv.box.querySelector('.memory-back'), null, 'the remote\'s Back key, not a button to reach');
    assert.ok(tv.box.querySelector('.memory-crumbs').children.every(c => typeof c === 'string' || c.tagName === 'SPAN'));
    assert.equal(tv.doc.activeElement.textContent.startsWith('Rex'), true, 'focus lands on the first row');
});

test('a slow answer that arrives after Back is dropped; failures and gone memories say so plainly', async () => {
    const h = harness();
    const slow = deferred();
    h.api.memoryEntity = () => slow.promise;
    h.controller.openKind('Person', 'People'); await h.settle();
    h.row('Person 3').click();
    assert.match(h.box.textContent, /Looking…/);
    h.controller.back();
    slow.resolve(ALEX); await h.settle();
    assert.deepEqual(h.crumbs(), ['Memory', 'People'], 'still on the list');
    h.api.memoryEntity = async () => { throw new Error('bolt://secret'); };
    h.controller.openEntity(5, 'Gone'); await h.settle();
    assert.match(h.box.textContent, /Nodie can't read her memory right now\./);
    assert.doesNotMatch(h.box.textContent, /secret/);
    h.api.memoryEntity = async () => ({ status: 'hidden', reason: 'Memory names are hidden on the TV.' });
    h.controller.openEntity(6, 'Hidden'); await h.settle();
    assert.match(h.box.textContent, /hidden on the TV/);
});

test('very long trails stay bounded; reset goes back to Memory', async () => {
    const h = harness();
    for (let i = 0; i < 60; i++) h.controller.openEntity(90, 'Rex');
    await h.settle();
    assert.ok(h.controller.depth < 40);
    assert.equal(h.controller.crumbs()[0], 'Memory');
    h.controller.reset();
    assert.equal(h.controller.depth, 0);
});

test('desktop back keys', () => {
    assert.equal(isBackKey({ key: 'Escape' }), true);
    assert.equal(isBackKey({ key: 'ArrowLeft', altKey: true }), true);
    assert.equal(isBackKey({ key: 'ArrowLeft' }), false, 'plain Left is not Back on the desktop');
});

test('wiring: markup, Settings, the TV layout\'s Back, and the preload bridge', () => {
    const html = fs.readFileSync('settings.html', 'utf8'), js = fs.readFileSync('settings.js', 'utf8'), tv = fs.readFileSync('modules/settings-tv.js', 'utf8'), preload = fs.readFileSync('preload.js', 'utf8');
    const section = html.slice(html.indexOf('id="sec-memory"'), html.indexOf('id="sec-log"'));
    assert.match(section, /<div id="memory-browse" class="memory-browse" hidden>[^]*<ol id="memory-kinds" class="memory-rows"><\/ol>/);
    assert.ok(section.indexOf('id="memory-browse"') < section.indexOf('<div data-tv-hide>'), 'Browse is on the TV too (names only after asking)');
    assert.ok(html.indexOf('modules/memory-explorer.js') < html.indexOf('src="settings.js"'));
    // Every kind is a row that opens the explorer; on the TV, names need the owner's yes first.
    assert.match(js, /button\.onclick = \(\) => openKind\(kind\);/);
    assert.match(js, /if \(!tvLayout\(\) \|\| memoryNamesAsked\) return true;\s*if \(!await ui\.confirm\("Show memory names on the TV\?[^"]*", 'Show names', 'Keep hidden'\)\) return false;\s*try \{ await api\.memoryNamesOnTv\(\);/);
    assert.match(js, /ui\.paneBack = \(\) => \{\s*if \(memoryExplorer\.depth === 0 \|\| !el\('sec-memory'\)\.contains\(document\.activeElement\)\) return false;\s*return memoryExplorer\.back\(\);/);
    // The TV layout asks the section first, then leaves it (additive: toList is unchanged).
    assert.match(tv, /function paneBack\(\) \{ if \(!closeConnection\(\) && !ui\.paneBack\?\.\(\)\) toList\(\); \}/);
    assert.match(tv, /case 'to-list': paneBack\(\); break;/);
    for (const name of ['memoryList', 'memoryEntity', 'memoryRelated', 'memoryNamesOnTv']) assert.match(preload, new RegExp(`${name}:`));
    // No writes from Settings: no forget/delete for memories.
    assert.doesNotMatch(js + preload, /memoryForget|memoryDelete|delete_memory/);
});
