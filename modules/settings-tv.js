/**
 * TV layout for settings.html (full-screen modes only), shown in a narrow side panel on the right
 * of the TV (main.js), like Sofa Launcher's container detail panel. Drill-down: the panel lists
 * the sections, each with its current state; OK opens one to fill the panel; "Advanced" opens a
 * second list; Back goes up one level; Back at the first list closes settings. Left does what Back
 * does wherever it has nothing else to do (no control to its left, not a switch or a caret). Remote-only
 * operation (arrows, OK, Back). It reorganises the existing form, so every id and handler in
 * settings.js keeps working; the desktop window is untouched.
 * Key routing and the list's shape are in modules/tv-settings-nav.js; side-by-side geometry in
 * modules/spatial-nav.js; wording in modules/settings-copy.js.
 *
 * Switches and choices apply immediately, with a short confirmation. A text field is saved with
 * OK; leaving it unsaved discards the change. Destructive actions ask first, with the safe answer
 * focused.
 */
(() => {
    const api = window.nodie, nav = window.NodieTvSettingsNav, spatial = window.NodieSpatialNav, ui = window.NodieSettingsUi, copy = window.NodieSettingsCopy;
    if (!api?.settingsPresentation || !nav || !spatial || !ui || !copy) return;
    const { route, buildList, findSection } = nav;
    const root = document.documentElement;
    root.classList.add('tv-pending');
    api.settingsPresentation()
        .then(presentation => {
            if (presentation?.layout !== 'tv') return;
            setup(presentation);
            // Opened by voice ("Nodie, add my voice"): go straight into that section.
            return api.takeSettingsSection?.().then(section => { if (section) openAt(section); }).catch(() => {});
        })
        .catch(() => {})
        .finally(() => {
            root.classList.remove('tv-pending');
            // Focus only once the layout is visible, or the first remote key is lost.
            if (root.classList.contains('tv')) (level === 'pane' ? controls()[0] || sections[active] : items[cursor])?.focus();
        });
    // What Back does, by level. The button does what the remote's Back does.
    const HINTS = { list: 'Close settings', nested: 'Back', pane: 'Back' };
    // What OK does to the focused control.
    const OK_HINTS = { button: 'Select', select: 'Choose', text: 'Save', scroll: '' };
    // Sofa Launcher's remote "back" icon (github.com/BenGWeeks/sofa-launcher RemoteIcon.svelte, MIT), so Back looks the same in both apps.
    const BACK_ICON = 'M9 4 3 8l6 4M3 8h14q4 0 4 4v5q0 3-3 3h-5';

    const make = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };
    // Settings saved one key at a time (the main process validates a partial patch).
    const CONFIG = { announcementsEnabled: 'ANNOUNCEMENTS_ENABLED', announcementsAway: 'ANNOUNCEMENTS_AWAY', mediaAnnouncementsEnabled: 'MEDIA_ANNOUNCEMENTS_ENABLED', youtubeAnnouncementsEnabled: 'YOUTUBE_ANNOUNCEMENTS_ENABLED', youtubeSkipShorts: 'YOUTUBE_SKIP_SHORTS', avatarEnabled: 'AVATAR_ENABLED', avatarIdleEnabled: 'AVATAR_IDLE_ENABLED', theme: 'THEME', ...Object.fromEntries((window.NodieThemes?.options() || []).map(option => [option.alias, option.key])), curiosityLevel: 'CURIOSITY_LEVEL', thinkMode: 'THINK_MODE', wakeWord: 'WAKE_WORD', microphoneDevice: 'MICROPHONE_DEVICE', room: 'NODIE_ROOM', assistantName: 'ASSISTANT_NAME', unmuteBackendUrl: 'UNMUTE_BACKEND_URL', voiceModel: 'VOICE_MODEL', globalHotkey: 'GLOBAL_HOTKEY' };

    // `lists` are the section lists (root and one per group); `list` names the one on screen and
    // `cursor` the focused row in it; `active` is the opened section.
    let lastInPane = null, level = 'list', list = 'root', cursor = 0, active = 0, items = [], sections = [], meta = [], lists = { root: [] }, places = { root: 0 }, pane, overlay = null, backLabel, okHint, okLabel, heading, crumb;
    const isText = node => node?.matches?.('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea');
    // An opened section without controls holds focus itself (Back still returns).
    const kindOf = node => node === sections[active] ? 'scroll' : node.matches('input[type="checkbox"]') ? 'switch' : node.matches('select') ? 'select' : isText(node) ? 'text' : node.classList.contains('tv-scroll') ? 'scroll' : 'button';
    const visible = node => !node.disabled && !node.closest('[hidden]') && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
    // Status blocks take focus only when they overflow, so there is something to scroll.
    const worthFocus = node => !node.classList.contains('tv-scroll') || node.scrollHeight > node.clientHeight + 1;
    const controls = () => [...sections[active].querySelectorAll('button, input, select, textarea, a[href], .tv-scroll')].filter(node => visible(node) && worthFocus(node));
    const rect = node => node.getBoundingClientRect();

    /**
     * The value a text field had when the remote entered it: what Back, or leaving without OK,
     * puts back. Recorded once per visit. A focus event that arrives while the field already has a
     * baseline (the window was re-activated, e.g. after Sofa's keyboard) must not replace it with
     * the unsaved text, or OK would find nothing to save.
     */
    function enterText(input) { if (input.dataset.tvSaved === undefined) input.dataset.tvSaved = input.value; }
    /**
     * Focus left the field. When only the window lost focus the field is still the active element:
     * the visit continues. Otherwise the visit is over: a field that saves on OK drops an unsaved
     * change, and the baseline is cleared (settings.js may replace the value before the next visit,
     * e.g. the person name when another person is chosen).
     */
    function leaveText(input) {
        if (document.activeElement === input) return;
        if (CONFIG[input.id] && input.dataset.tvSaved !== undefined) input.value = input.dataset.tvSaved;
        delete input.dataset.tvSaved;
    }

    function setSofa(sofa) {
        if (sofa?.background) root.dataset.sofaBackground = sofa.background; else delete root.dataset.sofaBackground;
        if (sofa?.theme) root.dataset.sofaTheme = sofa.theme; else delete root.dataset.sofaTheme;
    }

    function setup(presentation) {
        root.classList.add('tv');
        // The side panel (Sofa's plain detail-panel look) sizes its type from the TV's width, not its
        // own (settings-tv.css); only a full-screen window takes Sofa's backdrop.
        if (presentation.panel) root.classList.add('tv-panel'); else document.body.classList.add('tv-fullscreen');
        if (presentation.sofa) { setSofa(presentation.sofa); api.onSofaAppearance?.(setSofa); }
        const header = document.querySelector('.settings-header');
        heading = header.querySelector('h1');
        sections = [...document.querySelectorAll('body > .section')];
        // Names, grouping and spoken-command keys come from data-tv-* attributes, never the visible text.
        meta = sections.map((section, index) => ({
            name: section.dataset.tvName || section.querySelector('h2')?.textContent.trim() || `Section ${index + 1}`,
            id: section.id, group: section.dataset.tvGroup || null, hide: 'tvHide' in section.dataset, key: section.dataset.tvKey || null
        }));
        lists = buildList(meta);
        const menu = make('nav', { id: 'tv-sections' });
        menu.setAttribute('aria-label', 'Settings sections');
        pane = make('main', { id: 'tv-pane' });
        for (const [name, entries] of Object.entries(lists)) {
            places[name] = 0;
            entries.forEach((entry, position) => {
                entry.value = make('span', { className: 'tv-section-value' });
                entry.button = make('button', { type: 'button', className: 'tv-section-item' }, make('span', { className: 'tv-section-name', textContent: entry.name }), entry.value);
                entry.button.dataset.list = name;
                entry.button.addEventListener('click', () => { if (list !== name) showList(name); cursor = position; openEntry(); });
                menu.append(entry.button);
            });
        }
        sections.forEach(section => { section.tabIndex = -1; pane.append(section); });
        // Inside a section, a crumb replaces the header and names the section, so it stays known
        // after the heading has scrolled away.
        crumb = make('p', { id: 'tv-crumb' });
        backLabel = make('span', { textContent: HINTS.list });
        // Out of the remote's focus order: on the remote, Back is the key itself.
        const back = make('button', { type: 'button', className: 'tv-back', tabIndex: -1 }, make('span', { className: 'tv-key' }, backIcon()), backLabel);
        back.addEventListener('click', () => (overlay ? overlay.cancel() : level === 'pane' ? paneBack() : list !== 'root' ? listBack() : window.close()));
        okLabel = make('span', { textContent: 'Open' });
        okHint = make('span', { className: 'tv-ok-hint' }, make('span', { className: 'tv-key', textContent: 'OK' }), okLabel);
        const shell = make('div', { id: 'tv-shell' }, header, crumb, menu, pane, make('p', { id: 'tv-hint' }, back, okHint));
        document.body.prepend(shell);
        decorate(presentation);
        compactConnections();
        ui.choose = choose;
        showList('root');
        show(lists.root.find(entry => entry.type === 'section')?.index ?? 0);
        items[0]?.focus();
        updateStatus();
        api.onSettingsSection?.(openAt);
        document.addEventListener('keydown', onKey, true);
        document.addEventListener('nodie-settings-data', updateStatus);
        document.addEventListener('focusin', event => {
            if (sections[active]?.contains(event.target)) lastInPane = event.target;
            if (isText(event.target)) enterText(event.target);
            updateOkHint();
        });
        // Decided once the focus change has settled, when the active element says where focus went.
        document.addEventListener('focusout', event => { const input = event.target; if (isText(input)) setTimeout(() => leaveText(input)); });
        document.addEventListener('change', updateOkHint);
        pane.addEventListener('scroll', updateMore);
        // The window may not have focus yet when the layout is built.
        window.addEventListener('focus', () => { if (document.activeElement === document.body) (level === 'list' ? items[cursor] : controls()[0] || sections[active]).focus(); });
    }

    function decorate(presentation) {
        // Switches show their state in words, not colour alone (CSS fills in On/Off).
        for (const box of document.querySelectorAll('.section input[type="checkbox"]')) box.after(make('span', { className: 'tv-state' }));
        for (const block of document.querySelectorAll('.section pre')) { block.classList.add('tv-scroll'); block.tabIndex = 0; }
        const typing = presentation.sofa
            ? 'To type, open Sofa’s menu → Keyboard / mic while this field is selected. Press OK to save.'
            : 'Needs a keyboard. Press OK to save.';
        for (const [id, key] of Object.entries(CONFIG)) {
            const input = document.getElementById(id);
            if (!input) continue;
            // Text is saved with OK only (the browser's change event also fires when focus leaves).
            if (isText(input)) input.closest('.setting-row')?.querySelector('.setting-label')?.append(make('p', { className: 'tv-note', textContent: typing }));
            else {
                // A chooser gives focus back to its select before the chosen value is set.
                if (input.matches('select')) input.addEventListener('focus', () => applied.set(input, input.value));
                input.addEventListener('change', () => save(input, key));
            }
        }
    }

    // Each choice list's value in force, recorded as the remote enters it.
    const applied = new WeakMap();
    /**
     * Connections on the TV: one line per connection (its name, status chip and a chevron), so the
     * whole list fits on screen. OK opens one: only it shows, with its description, status line,
     * set-up note and controls; Back (or Left with nothing to its left) closes it again. Rows that
     * settings.js adds later (one per connection manifest) are made compact as they arrive.
     */
    function compactConnections() {
        const list = document.getElementById('connections-list');
        if (!list) return;
        const compact = row => {
            const head = row.querySelector(':scope > .connection-head');
            if (!head || row.querySelector(':scope > .tv-connection-open')) return;
            const opener = make('button', { type: 'button', className: 'tv-connection-open' });
            head.replaceWith(opener); opener.append(head);
            opener.addEventListener('click', () => (row.classList.contains('tv-open') ? closeConnection() : openConnection(row)));
        };
        for (const row of list.children) compact(row);
        new MutationObserver(() => { for (const row of list.children) compact(row); }).observe(list, { childList: true });
    }
    function openConnection(row) {
        closeConnection(false);
        row.classList.add('tv-open'); row.parentElement.classList.add('tv-has-open');
        row.closest('.section')?.classList.add('tv-connection-opened');
        pane.scrollTop = 0;
        const all = controls(), opener = row.querySelector('.tv-connection-open');
        focusInPane(all.find(node => node !== opener && row.contains(node)) || opener);
    }
    /** Close the open connection, if any, back to the list on its row. False when none was open. */
    function closeConnection(refocus = true) {
        const row = document.querySelector('#connections-list > .tv-open');
        if (!row) return false;
        row.classList.remove('tv-open'); row.parentElement.classList.remove('tv-has-open');
        row.closest('.section')?.classList.remove('tv-connection-opened');
        if (refocus) focusInPane(row.querySelector('.tv-connection-open'));
        return true;
    }

    async function save(input, key) {
        const value = input.type === 'checkbox' ? input.checked : input.value;
        const before = input.dataset.tvSaved;
        // A choice puts back the value in force when it is not saved, rather than show one that is not.
        const previous = input.matches('select') ? applied.get(input) : undefined;
        if (isText(input) && before === value) return;
        // Recorded at once, so moving on while it is being saved does not discard it.
        if (isText(input)) input.dataset.tvSaved = value;
        try {
            await api.saveSettings({ [key]: value });
            if (input.matches('select')) applied.set(input, value);
            ui.toast('Saved');
        } catch (error) {
            if (input.type === 'checkbox') input.checked = !value;
            else if (previous !== undefined && input.value === value) { input.value = previous; input.dispatchEvent(new Event('nodie-reverted', { bubbles: true })); }
            else if (isText(input)) { input.dataset.tvSaved = before; input.value = before ?? input.value; }
            ui.toast(`Not saved: ${String(error.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`, 'error');
        }
        updateStatus();
    }

    /** The value beside each row of the list: what is on, how many people, what needs attention. */
    function updateStatus() {
        const data = window.NodieSettingsState || {}, value = id => document.getElementById(id);
        const status = copy.listStatus({
            faceOn: data.config ? value('avatarEnabled').checked : undefined,
            theme: data.config && window.NodieThemes ? window.NodieThemes.label(value('theme').value) : undefined,
            people: data.people && { enabled: Boolean(data.people.enabled), only: data.people.only || null, count: data.people.count || 0 },
            curiosity: data.config ? value('curiosityLevel').value : undefined,
            thinking: data.config ? value('thinkMode').value : undefined,
            journal: data.journal && { enabled: Boolean(data.journal.enabled), retentionDays: data.journal.retentionDays },
            updates: copy.updatesWaiting(data.security), alerts: data.diagnostics ? copy.health(data.diagnostics).items.length : 0,
            memory: data.memory === undefined ? undefined : data.memory?.status === 'connected' ? data.memory.total : null,
            connections: data.connections || undefined,
            google: data.google?.state
        });
        for (const entries of Object.values(lists)) for (const entry of entries) entry.value.textContent = status[String(entry.id || '').replace(/^sec-/, '')] || '';
    }
    function updateOkHint() {
        const current = document.activeElement;
        const inPane = level === 'pane' && sections[active]?.contains(current);
        const text = overlay ? 'Choose' : level !== 'pane' ? 'Open' : !inPane ? '' : kindOf(current) === 'switch' ? (current.checked ? 'Turn off' : 'Turn on') : OK_HINTS[kindOf(current)];
        okLabel.textContent = text; okHint.hidden = !text;
    }
    /** Fade the edge of the section that has more beyond it. */
    function updateMore() {
        pane.classList.toggle('tv-more-up', pane.scrollTop > 1);
        pane.classList.toggle('tv-more-down', pane.scrollTop + pane.clientHeight < pane.scrollHeight - 1);
    }

    /** Put one list on screen (the first list, or a group's). */
    function showList(name) {
        places[list] = cursor;
        list = name; cursor = places[name] || 0;
        items = lists[name].map(entry => entry.button);
        for (const entries of Object.values(lists)) for (const entry of entries) entry.button.hidden = entry.button.dataset.list !== name;
        heading.textContent = name === 'root' ? 'Settings' : lists.root.find(entry => entry.group === name)?.name || name;
        root.classList.toggle('tv-in-group', name !== 'root');
        mark();
    }
    const mark = () => items.forEach((item, i) => item.toggleAttribute('aria-current', i === cursor));
    function show(index) {
        active = index;
        sections.forEach((section, i) => section.classList.toggle('tv-active', i === index));
        pane.scrollTop = 0;
    }
    /**
     * Focus a control and bring it into view. The first control also brings back the heading and
     * whatever is written above it; the last one, whatever follows it.
     */
    function focusInPane(node) {
        node.focus({ preventScroll: true });
        node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const all = controls(), box = rect(node), top = box.top - rect(pane).top + pane.scrollTop;
        if (node === all[0] && top + box.height <= pane.clientHeight) pane.scrollTop = 0;
        else if (node === all[all.length - 1] && pane.scrollHeight - top <= pane.clientHeight) pane.scrollTop = pane.scrollHeight;
        updateMore();
    }
    // A control that disables itself while it works loses focus; give it back when it is ready.
    function keepFocus(node, tries = 60) {
        if (!node.disabled) return;
        const wait = setInterval(() => {
            if (--tries < 0 || !node.isConnected) return clearInterval(wait);
            if (node.disabled) return;
            clearInterval(wait);
            if (document.activeElement === document.body && level === 'pane') focusInPane(node);
        }, 50);
    }
    function backIcon() {
        const NS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
        for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
        path.setAttribute('d', BACK_ICON); svg.append(path);
        return svg;
    }
    /** Drill-down: a list and an opened section take turns to fill the panel. */
    function view(next) {
        level = next;
        root.classList.toggle('tv-in-section', next === 'pane');
        backLabel.textContent = next === 'pane' ? HINTS.pane : list === 'root' ? HINTS.list : HINTS.nested;
        updateOkHint();
    }
    // Spoken "add my voice/face": the section whose data-tv-key is that key, wherever it is listed.
    // A chooser or confirmation left open is cancelled first.
    function openAt(key) {
        const found = findSection(meta, key);
        if (!found) return;
        overlay?.cancel();
        showList(found.list); cursor = found.position; mark();
        show(found.index); enterSection();
    }
    /** OK on a row of the list: open the group's list, or the section. */
    function openEntry() {
        const entry = lists[list][cursor];
        if (!entry) return;
        mark();
        if (entry.type === 'group') { showList(entry.group); view('list'); items[cursor]?.focus(); return; }
        show(entry.index); enterSection();
    }
    // The section must be on screen before its controls can be found (they must be visible).
    function enterSection() {
        closeConnection(false);
        view('pane'); pane.scrollTop = 0;
        crumb.textContent = `Settings · ${meta[active]?.name || ''}`;
        // settings.js reloads what the section shows (there are no Refresh buttons).
        document.dispatchEvent(new CustomEvent('nodie-section-open', { detail: sections[active].id }));
        focusInPane(controls()[0] || sections[active]);
    }
    function toList() { view('list'); updateStatus(); items[cursor]?.focus(); }
    // Back (and Left) inside a section: an opened connection closes, or a section with levels of its
    // own (Memory's explorer, NodieSettingsUi.paneBack) goes up one, before the section is left.
    function paneBack() { if (!closeConnection() && !ui.paneBack?.()) toList(); }
    function listBack() {
        const group = list;
        showList('root'); cursor = Math.max(0, lists.root.findIndex(entry => entry.group === group)); mark();
        view('list'); items[cursor]?.focus();
    }

    function state(current) {
        if (level !== 'pane') return { level, nested: list !== 'root' };
        const kind = kindOf(current);
        const value = current.value ?? '', start = kind === 'text' ? current.selectionStart : null;
        const caret = kind !== 'text' ? undefined : (start === null || value === '') ? 'empty' : start === 0 && current.selectionEnd === 0 ? 'start' : start >= value.length ? 'end' : 'middle';
        // Up/Down follow the form's reading order, so every control is reachable with them alone;
        // Left/Right move between controls side by side on the same row (geometry).
        const next = key => {
            const all = controls(), index = all.indexOf(current);
            if (key === 'ArrowUp' || key === 'ArrowDown') return all[index + (key === 'ArrowDown' ? 1 : -1)];
            const r = rect(current);
            const row = all.filter(node => node !== current).map(node => ({ node, rect: rect(node) })).filter(({ rect: o }) => o.y < r.y + r.height && o.y + o.height > r.y);
            return spatial.nearest(r, row, key)?.node;
        };
        const paneCanScroll = { up: pane.scrollTop > 1, down: pane.scrollTop + pane.clientHeight < pane.scrollHeight - 1 };
        // "Far": moving focus there would skip text that has not been on screen yet.
        const farNeighbour = key => {
            const node = next(key);
            if (!node) return false;
            const target = rect(node), box = rect(pane);
            return key === 'ArrowDown' ? target.bottom > box.bottom + box.height * 0.9 : key === 'ArrowUp' ? target.top < box.top - box.height * 0.9 : false;
        };
        return {
            level, kind, caret, dirty: kind === 'text' && current.dataset.tvSaved !== undefined && current.dataset.tvSaved !== current.value,
            autosave: Boolean(CONFIG[current.id]),
            // The section itself scrolls the panel; a status block scrolls its own contents.
            canScroll: kind !== 'scroll' ? undefined : current === sections[active] ? paneCanScroll : { up: current.scrollTop > 1, down: current.scrollTop + current.clientHeight < current.scrollHeight - 1 },
            paneCanScroll, farNeighbour,
            hasNeighbour: key => Boolean(next(key)),
            next
        };
    }

    function onKey(event) {
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        const current = document.activeElement;
        if (level === 'pane' && items.includes(current)) view('list');
        // Focus can drop to the page when a control disables itself while it works (the
        // recognition switches do) or a list is redrawn. Put it back before acting on the key.
        if (!overlay && (level === 'list' ? !items.includes(current) : !sections[active].contains(current))) {
            event.preventDefault(); event.stopPropagation();
            if (level === 'list') items[cursor]?.focus();
            else focusInPane(lastInPane && sections[active].contains(lastInPane) && visible(lastInPane) ? lastInPane : controls()[0] || sections[active]);
            return;
        }
        const s = state(current);
        const action = route(event.key, s);
        if (action.type === 'native') return;
        event.preventDefault(); event.stopPropagation();
        // Holding Left moves along a row; it must not then fall through the levels to closing settings.
        if (event.repeat && event.key === 'ArrowLeft' && ['to-list', 'list-back', 'close'].includes(action.type)) return;
        if (event.repeat && ['choose', 'activate', 'close', 'open-chooser', 'save-text', 'enter-section', 'list-back', 'set-switch'].includes(action.type)) return;
        switch (action.type) {
        case 'list-move': cursor = Math.max(0, Math.min(items.length - 1, cursor + action.delta)); mark(); items[cursor]?.focus(); break;
        case 'enter-section': openEntry(); break;
        case 'list-back': listBack(); break;
        case 'close': window.close(); break;
        // An opened connection, or a level inside Memory's explorer, closes before the section is left.
        case 'to-list': paneBack(); break;
        case 'move':
            if (action.discard) { current.value = current.dataset.tvSaved; ui.toast('Change discarded'); }
            focusInPane(s.next(action.key));
            break;
        case 'pane-scroll': pane.scrollBy({ top: action.delta * pane.clientHeight * 0.6 }); break;
        case 'scroll': { const box = current === sections[active] ? pane : current; box.scrollBy({ top: action.delta * Math.max(60, box.clientHeight * 0.8) }); break; }
        case 'activate': current.click(); keepFocus(current); break;
        case 'set-switch': if (current.checked !== action.on) { current.click(); keepFocus(current); } break;
        case 'open-chooser': openChooser(current); break;
        case 'save-text': {
            const key = CONFIG[current.id];
            if (key) { save(current, key); break; }
            // A form field: OK presses the form's button (data-tv-submit) or the one beside the field.
            const submit = current.dataset.tvSubmit ? document.getElementById(current.dataset.tvSubmit) : current.parentElement?.querySelector('button');
            if (submit && !submit.disabled) { submit.click(); keepFocus(submit); }
            break;
        }
        case 'revert-text': current.value = current.dataset.tvSaved; ui.toast('Change discarded'); break;
        case 'step': overlay?.step(action.delta); break;
        case 'choose': overlay?.choose(); break;
        case 'cancel': overlay?.cancel(); break;
        default: break;
        }
    }

    /** A modal list of options or answers: Up/Down (or Left/Right) move, OK chooses, Back cancels. */
    function openOverlay({ title, message, options, index, selected = -1, onChoose, onCancel, origin, className }) {
        const box = make('div', { className: `tv-overlay ${className}` });
        box.setAttribute('role', className === 'tv-dialog' ? 'alertdialog' : 'listbox');
        const card = make('div', { className: 'tv-overlay-card' }, make('h2', { textContent: title }));
        if (message) card.append(make('p', { textContent: message }));
        // The option in force is ticked, so it can be seen before moving.
        const buttons = options.map((label, i) => make('button', { type: 'button', textContent: label, className: i === selected ? 'tv-option tv-current' : 'tv-option' }));
        card.append(make('div', { className: 'tv-options' }, ...buttons));
        box.append(card); document.body.append(box);
        const previous = level; level = className === 'tv-dialog' ? 'dialog' : 'chooser';
        let at = Math.max(0, Math.min(buttons.length - 1, index));
        const focus = () => { buttons.forEach((b, i) => b.toggleAttribute('aria-selected', i === at)); buttons[at].focus(); buttons[at].scrollIntoView({ block: 'nearest' }); };
        const close = () => { box.remove(); overlay = null; level = previous; if (origin?.isConnected) origin.focus(); updateOkHint(); };
        overlay = {
            step(delta) { at = Math.max(0, Math.min(buttons.length - 1, at + delta)); focus(); },
            choose() { const chosen = at; close(); onChoose(chosen); },
            cancel() { close(); onCancel?.(); }
        };
        focus();
    }
    function openChooser(select) {
        // Options marked data-tv-hide (e.g. a test mode) are offered only while they are the value in force.
        const options = [...select.options].filter(option => !('tvHide' in option.dataset) || option.selected);
        if (!options.length) { ui.toast('Nothing to choose from yet'); return; }
        const title = select.dataset.title || select.closest('.setting-row')?.querySelector('h3')?.textContent || select.getAttribute('aria-label') || 'Choose';
        const selected = options.findIndex(option => option.selected);
        openOverlay({
            title, options: options.map(option => option.textContent), index: Math.max(0, selected), selected, origin: select, className: 'tv-chooser',
            onChoose: i => { if (options[i].selected) return; select.value = options[i].value; select.dispatchEvent(new Event('change', { bubbles: true })); }
        });
    }
    /** settings.js asks its questions through this (NodieSettingsUi.choose): -1 when cancelled. */
    function choose({ title, message, options, index = 0, confirm = false }) {
        return new Promise(resolve => openOverlay({ title, message, options, index, origin: document.activeElement, className: confirm ? 'tv-dialog' : 'tv-chooser', onChoose: resolve, onCancel: () => resolve(-1) }));
    }
})();
