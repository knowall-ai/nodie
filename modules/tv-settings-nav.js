/**
 * Remote key routing for the TV settings screen (arrows, OK/Enter, Back/Escape only), and the
 * shape of its section list. Pure: given where focus is, return what to do.
 * modules/settings-tv.js performs it.
 *
 * Levels: 'list' (section names; `nested` inside a group such as Advanced), 'pane' (one section),
 * 'chooser' (options of a select or the actions for a row), 'dialog' (a confirmation).
 * Control kinds in the pane: 'button', 'switch', 'select', 'text', 'scroll'.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.NodieTvSettingsNav = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
    const ARROWS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
    const BACK = ['Escape', 'Backspace', 'BrowserBack', 'GoBack'];
    const OK = ['Enter', ' '];
    /**
     * @param {string} key KeyboardEvent.key
     * @param {object} s
     *   level, kind, nested (list only),
     *   caret: 'start'|'end'|'middle'|'empty' for text fields,
     *   dirty: text value differs from the saved one,
     *   autosave: the text field saves by itself on OK (so leaving it unsaved discards the change),
     *   canScroll: { up, down } for scroll blocks,
     *   paneCanScroll: { up, down } for the section as a whole,
     *   hasNeighbour: (arrowKey) => boolean, a control in that direction within the pane,
     *   farNeighbour: (arrowKey) => boolean, that control is more than a page away
     * @returns {{type: string, [k: string]: any}}
     */
    function route(key, s) {
        const back = BACK.includes(key), ok = OK.includes(key), arrow = ARROWS.includes(key);
        if (s.level === 'dialog' || s.level === 'chooser') {
            if (back) return { type: 'cancel' };
            if (ok) return { type: 'choose' };
            if (arrow) return { type: 'step', delta: key === 'ArrowUp' || key === 'ArrowLeft' ? -1 : 1 };
            return { type: 'ignore' };
        }
        if (s.level === 'list') {
            if (back) return s.nested ? { type: 'list-back' } : { type: 'close' };
            if (key === 'ArrowUp' || key === 'ArrowDown') return { type: 'list-move', delta: key === 'ArrowUp' ? -1 : 1 };
            if (key === 'ArrowRight' || ok) return { type: 'enter-section' };
            // Left goes back, as Back does: up from a group's list, or out of settings.
            if (key === 'ArrowLeft') return s.nested ? { type: 'list-back' } : { type: 'close' };
            return { type: 'native' };
        }
        // Pane. Back leaves a section; so does Left, but only where Left has nothing else to do
        // (a switch turning off, a caret moving, a control to the left all keep it).
        const vertical = key === 'ArrowUp' || key === 'ArrowDown', direction = key === 'ArrowUp' ? 'up' : 'down';
        if (s.kind === 'text') {
            // Typing (including Sofa's on-screen keyboard, which sends real key presses) is native.
            if (key === 'Backspace') return { type: 'native' };
            if (back) return s.dirty ? { type: 'revert-text' } : { type: 'to-list' };
            if (key === 'Enter') return { type: 'save-text' };
            if (key === 'ArrowLeft' && !['start', 'empty'].includes(s.caret)) return { type: 'native' };
            if (key === 'ArrowRight' && !['end', 'empty'].includes(s.caret)) return { type: 'native' };
            if (!arrow) return { type: 'native' };
        }
        if (back) return { type: 'to-list' };
        if (ok) return s.kind === 'select' ? { type: 'open-chooser' } : s.kind === 'scroll' || s.kind === 'text' ? { type: 'ignore' } : { type: 'activate' };
        if (!arrow) return { type: 'native' };
        // A switch is set with Left (off) and Right (on), as well as toggled with OK.
        if (s.kind === 'switch' && !vertical) return { type: 'set-switch', on: key === 'ArrowRight' };
        if (s.kind === 'scroll' && vertical && s.canScroll?.[direction]) return { type: 'scroll', delta: key === 'ArrowUp' ? -1 : 1 };
        if (s.hasNeighbour?.(key)) {
            // Text between two controls that are more than a page apart is read a page at a time.
            if (vertical && s.farNeighbour?.(key) && s.paneCanScroll?.[direction]) return { type: 'pane-scroll', delta: key === 'ArrowUp' ? -1 : 1 };
            // A field that saves on OK does not keep an unsaved change when focus moves on.
            return s.kind === 'text' && s.dirty && s.autosave ? { type: 'move', key, discard: true } : { type: 'move', key };
        }
        // Past the first or last control: what lies above or below still scrolls into view.
        if (vertical && s.paneCanScroll?.[direction]) return { type: 'pane-scroll', delta: key === 'ArrowUp' ? -1 : 1 };
        // Nothing to the left: back to the list. A text field with an unsaved change keeps it
        // (Back puts it back first; Left must not throw it away).
        if (key === 'ArrowLeft' && !(s.kind === 'text' && s.dirty)) return { type: 'to-list' };
        return { type: 'ignore' };
    }
    /** Clamp a list index, without wrapping (a TV list stops at its ends). */
    const step = (index, delta, length) => Math.max(0, Math.min(length - 1, index + delta));

    const GROUPS = { advanced: 'Advanced' };
    /**
     * The section lists, from each section's data-tv-* attributes (settings.html).
     * @param {Array<{name:string, id?:string, group?:string|null, hide?:boolean, key?:string|null}>} sections in page order
     * @returns {{root: Array, [group: string]: Array}} `root` holds the ungrouped sections, then one
     *   `{ type: 'group', group, name }` entry per group; each group lists its own sections.
     *   Section entries are `{ type: 'section', index, name, id }`; hidden sections are left out.
     */
    function buildList(sections) {
        const lists = { root: [] }, groups = [];
        sections.forEach((section, index) => {
            if (section.hide) return;
            const entry = { type: 'section', index, name: section.name, id: section.id || null };
            if (!section.group) { lists.root.push(entry); return; }
            if (!lists[section.group]) { lists[section.group] = []; groups.push(section.group); }
            lists[section.group].push(entry);
        });
        for (const group of groups) lists.root.push({ type: 'group', group, name: GROUPS[group] || group.charAt(0).toUpperCase() + group.slice(1), id: group });
        return lists;
    }
    /**
     * Where a spoken command's section is ("Nodie, add my voice" → key 'voices').
     * @returns {{list: string, position: number, index: number}|null} the list it is in, its place there, and its section index
     */
    function findSection(sections, key) {
        const index = sections.findIndex(section => key && section.key === key && !section.hide);
        if (index < 0) return null;
        const lists = buildList(sections), list = sections[index].group || 'root';
        return { list, position: lists[list].findIndex(entry => entry.index === index), index };
    }
    return { route, step, buildList, findSection };
});
