/**
 * Settings → Memory: browse what Nodie remembers. A count ("22 people") opens that kind of memory,
 * 20 at a time; a memory opens its own page (what she knows about it, and what it is linked to,
 * grouped by kind of link); every linked memory opens in turn. Breadcrumbs say where you are
 * ("Memory › People › Alice › Has pet"); Back goes up one level (the remote's Back via
 * NodieSettingsUi.paneBack in modules/settings-tv.js; Escape, Alt+Left or the Back button on the
 * desktop).
 *
 * Read-only: it only calls the read IPC (memoryList, memoryEntity, memoryRelated), which the main
 * process answers with fixed read-only queries (lib/memory-explorer.js).
 *
 * createController() is the navigation state (no DOM); render() draws it. Both are exported for
 * tests (tests/unit/memory-explorer-ui.test.js).
 */
(root => {
    const MAX_DEPTH = 40;
    const FAILED = "Nodie can't read her memory right now.";

    /**
     * Navigation state: a stack of views, Memory (home) at the bottom. Each view keeps its own
     * page, data and the row that was focused, so Back returns to exactly where you were.
     * onChange(view, { focus }) is called whenever there is something new to draw.
     */
    function createController({ api, onChange = () => {} }) {
        const stack = [{ kind: 'home', title: 'Memory' }];
        let token = 0;
        const current = () => stack[stack.length - 1];
        const changed = (focus = true) => onChange(current(), { focus });

        async function load(view) {
            const mine = ++token;
            view.loading = true; view.data = null;
            changed();
            let data;
            try {
                if (view.kind === 'list') data = await api.memoryList(view.label, view.page);
                else if (view.kind === 'entity') data = await api.memoryEntity(view.id);
                else data = await api.memoryRelated(view.id, view.type, view.outgoing, view.page);
            } catch { data = null; }
            // A newer step (or Back) happened while this one was loading: drop it.
            if (mine !== token || !stack.includes(view)) return;
            view.loading = false;
            view.data = data && typeof data === 'object' ? data : { status: 'unavailable', reason: FAILED };
            if (view.kind === 'entity' && view.data.status === 'ok') view.title = view.data.name;
            changed();
        }
        function push(view) {
            stack.push(view);
            // Very long trails keep Memory and the most recent steps.
            if (stack.length > MAX_DEPTH) stack.splice(1, stack.length - MAX_DEPTH);
            return load(view);
        }
        return {
            get depth() { return stack.length - 1; },
            get view() { return current(); },
            /** Breadcrumb titles, Memory first. */
            crumbs() { return stack.map(view => view.title); },
            /** "22 people" → the people, by name. */
            openKind(label, title) { return push({ kind: 'list', label, title, page: 0 }); },
            openEntity(id, name) { return push({ kind: 'entity', id, title: name || 'Memory' }); },
            /** All the memories in one group of the open memory's links ("Has pet"). */
            openGroup(group) {
                const entity = current();
                if (entity.kind !== 'entity') return Promise.resolve();
                return push({ kind: 'group', id: entity.id, type: group.type, outgoing: group.outgoing, title: group.heading, page: 0 });
            },
            /** Next (+1) or previous (-1) page of a list. False when there is no such page. */
            page(delta) {
                const view = current();
                if (view.kind !== 'list' && view.kind !== 'group') return false;
                const next = view.page + delta;
                if (next < 0 || (delta > 0 && !view.data?.hasMore)) return false;
                view.page = next; view.focus = null;
                load(view);
                return true;
            },
            /** Up one level. False at Memory itself (nothing to go back to). */
            back() {
                if (stack.length <= 1) return false;
                stack.pop(); token++;
                const view = current();
                if (view.kind !== 'home' && !view.data) load(view); else changed();
                return true;
            },
            /** A breadcrumb: back to that level. */
            goTo(index) {
                if (!Number.isInteger(index) || index < 0 || index >= stack.length - 1) return false;
                stack.length = index + 1; token++;
                const view = current();
                if (view.kind !== 'home' && !view.data) load(view); else changed();
                return true;
            },
            /** Back to Memory without drawing (the section was reopened). */
            reset() { stack.length = 1; token++; }
        };
    }

    const make = (doc, tag, props = {}, ...children) => { const node = Object.assign(doc.createElement(tag), props); for (const child of children) if (child !== null && child !== undefined && child !== '') node.append(child); return node; };
    const kindText = kind => kind ? kind.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ') : '';

    /**
     * Draw the controller's current view into `box` (Memory itself is drawn by settings.js, so the
     * box is hidden there). tv: the remote layout (breadcrumbs are text, and Back is the remote's).
     */
    function render(box, controller, { doc = box.ownerDocument, tv = false, focus = false } = {}) {
        const view = controller.view;
        box.hidden = view.kind === 'home';
        if (box.hidden) { box.replaceChildren(); return; }
        const m = (...args) => make(doc, ...args);
        // Remember where we are before moving, so Back can return to the same row.
        const go = (key, action) => () => { view.focus = key; action(); };
        const row = (key, name, detail, action) => {
            const button = m('button', { type: 'button', className: 'memory-row' }, m('span', { className: 'memory-row-name', textContent: name }), detail ? m('span', { className: 'memory-row-detail', textContent: detail }) : null);
            button.dataset.key = key;
            button.addEventListener('click', go(key, action));
            return m('li', {}, button);
        };

        const crumbs = controller.crumbs();
        const trail = m('nav', { className: 'memory-crumbs' });
        trail.setAttribute('aria-label', 'Where you are in memory');
        crumbs.forEach((title, i) => {
            if (i) trail.append(m('span', { className: 'memory-crumb-sep', textContent: '›' }));
            const last = i === crumbs.length - 1;
            if (last || tv) trail.append(m('span', { className: last ? 'memory-crumb memory-crumb-here' : 'memory-crumb', textContent: title }));
            else { const b = m('button', { type: 'button', className: 'memory-crumb', textContent: title }); b.addEventListener('click', () => controller.goTo(i)); trail.append(b); }
        });
        const back = m('button', { type: 'button', className: 'memory-back', textContent: '‹ Back' });
        back.addEventListener('click', () => controller.back());
        const heading = m('h3', { className: 'memory-explorer-title', textContent: view.title, tabIndex: -1 });
        const parts = [trail, m('div', { className: 'memory-explorer-head' }, tv ? null : back, heading)];

        const status = text => m('p', { className: 'memory-explorer-status', textContent: text });
        const data = view.data;
        if (view.loading) parts.push(status('Looking…'));
        else if (!data || data.status !== 'ok') parts.push(status(data?.reason || FAILED));
        else if (view.kind === 'entity') parts.push(...entity(data));
        else parts.push(...list(data));
        box.replaceChildren(...parts);

        if (focus) {
            const rows = [...box.querySelectorAll('.memory-row')];
            const target = rows.find(node => node.dataset.key === view.focus) || rows[0] || (tv ? heading : back);
            target.focus();
        }

        function list(page) {
            const items = page.items || [];
            if (!items.length) return [status(page.page ? 'Nothing more.' : 'Nothing here yet.')];
            const detail = item => [view.kind === 'group' ? kindText(item.kind) : '', item.about, item.ago ? `updated ${item.ago}` : ''].filter(Boolean).join(' · ');
            const out = [m('ol', { className: 'memory-rows' }, ...items.map(item => row(`m:${item.id}`, item.name, detail(item), () => controller.openEntity(item.id, item.name))))];
            const previous = page.page > 0, next = Boolean(page.hasMore);
            if (previous || next) {
                const pager = m('div', { className: 'memory-pager' });
                const count = page.total ? `${page.from}–${page.to} of ${page.total}` : `${page.from}–${page.to}`;
                if (previous) pager.append(pagerButton('prev', `Previous ${page.pageSize || 20}`, -1));
                pager.append(m('span', { className: 'memory-pager-count', textContent: count }));
                if (next) pager.append(pagerButton('next', `Next ${page.pageSize || 20}`, 1));
                out.push(pager);
            }
            return out;
        }
        function pagerButton(key, text, delta) {
            const button = m('button', { type: 'button', className: 'memory-row memory-page', textContent: text });
            button.dataset.key = `page:${key}`;
            button.addEventListener('click', go(`page:${key}`, () => controller.page(delta)));
            return button;
        }
        function entity(memory) {
            const out = [];
            const when = [kindText(memory.kind), memory.addedAgo ? `added ${memory.addedAgo}` : '', memory.updatedAgo && memory.updatedAgo !== memory.addedAgo ? `updated ${memory.updatedAgo}` : ''].filter(Boolean).join(' · ');
            if (when) out.push(m('p', { className: 'memory-explorer-meta', textContent: when }));
            if (memory.facts?.length) out.push(m('dl', { className: 'memory-facts' }, ...memory.facts.flatMap(fact => [m('dt', { textContent: fact.label }), m('dd', { textContent: fact.text })])));
            else out.push(status(`Nothing else noted about ${memory.name}.`));
            if (!memory.groups?.length) out.push(status('Not linked to anything yet.'));
            for (const group of memory.groups || []) {
                const key = `g:${group.type}:${group.outgoing ? 'out' : 'in'}`;
                const rows = group.items.map(item => row(`m:${item.id}`, item.name, kindText(item.kind), () => controller.openEntity(item.id, item.name)));
                if (group.total > group.items.length) rows.push(row(key, `See all ${group.total}`, group.heading, () => controller.openGroup(group)));
                out.push(m('section', { className: 'memory-group' }, m('h4', { textContent: group.total > 1 ? `${group.heading} (${group.total})` : group.heading }), m('ol', { className: 'memory-rows' }, ...rows)));
            }
            return out;
        }
    }

    /** Desktop keys inside the explorer: Escape or Alt+Left go back (the TV routes its own keys). */
    const isBackKey = event => event.key === 'Escape' || event.key === 'BrowserBack' || (Boolean(event.altKey) && event.key === 'ArrowLeft');

    const api = { createController, render, isBackKey };
    root.NodieMemoryExplorer = api;
    if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
