/**
 * Directional remote navigation for the avatar window (arrows, OK/Enter, Back/Escape).
 * Every visible, enabled button is reachable: an arrow moves to the nearest control in that
 * direction (modules/spatial-nav.js). Entering a [role="group"] from outside lands on its first
 * control, and pressing the opposite arrow straight away returns to where focus came from, so
 * Up from the device controls reaches Debug and Down comes back to the same control.
 * Scrollable regions marked [data-remote-scroll] (the debug log) take focus and scroll with
 * Up/Down until their edge, then focus moves on. Entering such a region from outside lands on the
 * region itself, never on a control inside it (Clear), which is then one Up away from its top.
 *
 * Text fields marked [data-remote-text] (the name in an introduction prompt) are reachable too and
 * behave as in TV Settings (#115): the value on entering is the baseline for that visit; typing,
 * including Sofa's on-screen keyboard (real key presses), is native; OK presses the button named
 * by data-remote-submit; Back puts back the baseline if the text changed, otherwise leaves the
 * field for that button; Left/Right move the caret until its edge, then move focus like Up/Down.
 * A window blur (Sofa's keyboard taking focus) does not end the visit.
 *
 * Up from the device controls with nothing above them puts the highlight away: no control is
 * focused (or shown as focused). Left, Right, Down or OK brings it back on the control it left;
 * Up alone leaves it away.
 */
(() => {
    const nav = window.NodieSpatialNav;
    const BACK = ['Escape', 'BrowserBack', 'GoBack']; // Backspace deletes text in a field.
    const textField = el => Boolean(el?.matches?.('input[data-remote-text]'));
    const editing = target => target?.closest?.('input, textarea, select, [contenteditable="true"]');
    const usable = el => !el.hidden && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && el.getClientRects().length > 0 && !el.closest?.('[hidden],[inert]');
    const scrollable = el => el.matches?.('[data-remote-scroll]');
    const candidates = () => [...document.querySelectorAll('button, [data-remote-scroll], input[data-remote-text]')]
        .filter(el => usable(el) && (!scrollable(el) || el.scrollHeight > el.clientHeight + 1));
    const group = el => el?.closest?.('[role="group"]') || null;
    const rect = el => el.getBoundingClientRect();
    let memory = null; // { from, to, key }: the last move, so its opposite can undo it.
    let parked = null; // The device control Up put the highlight away from.
    // Bring the highlight back where Up put it away; false when there is nothing to bring back.
    function unpark() {
        const control = parked;
        parked = null;
        if (!control || !candidates().includes(control)) return false;
        control.focus({ preventScroll: true });
        memory = null;
        return true;
    }

    function move(key) {
        const list = candidates();
        if (!list.length) return false;
        const current = document.activeElement;
        if (!list.includes(current)) {
            // The highlight was put away: Up keeps it away (and leaves the key to the page).
            if (parked && key === 'ArrowUp') return false;
            if (unpark()) return true;
            (list.find(el => group(el)?.id === 'avatar-controls') || list[0]).focus();
            memory = null;
            return true;
        }
        if (scrollable(current) && (key === 'ArrowUp' || key === 'ArrowDown')) {
            const down = key === 'ArrowDown';
            const room = down ? current.scrollHeight - current.clientHeight - current.scrollTop : current.scrollTop;
            if (room > 1) { current.scrollBy({ top: (down ? 1 : -1) * Math.max(40, current.clientHeight * 0.8) }); return true; }
        }
        let next = null;
        if (memory && memory.to === current && nav.opposite(memory.key) === key && list.includes(memory.from)) next = memory.from;
        else {
            // Sideways moves never land on a scroll region that contains the current control, and
            // from a scroll region they leave it rather than land on a control inside it.
            const sideways = key === 'ArrowLeft' || key === 'ArrowRight';
            const others = list.filter(el => el !== current && !(sideways && (el.contains?.(current) || (scrollable(current) && current.contains?.(el)))));
            next = nav.nearest(rect(current), others.map(el => ({ el, rect: rect(el) })), key)?.el || null;
            const target = group(next);
            if (next && target && target !== group(current)) next = list.find(el => group(el) === target) || next;
            // Entering a scroll region from outside lands on the region itself (the debug log), not on
            // a control inside it (Clear), wherever that control sits; Up at the log's top reaches it.
            const region = list.find(el => scrollable(el) && el !== next && el.contains?.(next));
            if (region && !region.contains(current)) next = region;
        }
        if (!next) {
            // Up past the device controls: no control stays highlighted.
            if (key === 'ArrowUp' && group(current)?.id === 'avatar-controls') { parked = current; memory = null; current.blur(); }
            return true;
        }
        parked = null;
        memory = { from: current, to: next, key };
        next.focus({ preventScroll: true });
        return true;
    }

    const caret = input => {
        const value = input.value, start = input.selectionStart;
        return start === null || start === undefined || value === '' ? 'empty' : start === 0 && input.selectionEnd === 0 ? 'start' : start >= value.length ? 'end' : 'middle';
    };
    // One visit, one baseline: a focus event while the field already has one (the window came back
    // after Sofa's keyboard) must not replace it with the unsaved text.
    document.addEventListener('focusin', event => { const input = event.target; if (textField(input) && input.dataset.remoteSaved === undefined) input.dataset.remoteSaved = input.value; });
    // Decided once focus has settled: if the field is still the active element only the window lost focus.
    document.addEventListener('focusout', event => { const input = event.target; if (textField(input)) setTimeout(() => { if (document.activeElement !== input) delete input.dataset.remoteSaved; }); });
    function textKey(event, input) {
        const key = event.key;
        if (key === 'Backspace') return;
        const submit = input.dataset.remoteSubmit ? document.getElementById(input.dataset.remoteSubmit) : null;
        if (BACK.includes(key)) {
            event.preventDefault();
            if (event.repeat) return;
            const saved = input.dataset.remoteSaved;
            if (saved !== undefined && saved !== input.value) {
                input.value = saved;
                window.NodieRenderer?.showNotification?.('Change discarded', 'info');
            } else if (submit && usable(submit)) { submit.focus(); memory = null; }
            return;
        }
        if (key === 'Enter') {
            event.preventDefault();
            if (!event.repeat && submit && usable(submit)) submit.click();
            return;
        }
        if (key === 'ArrowLeft' && !['start', 'empty'].includes(caret(input))) return;
        if (key === 'ArrowRight' && !['end', 'empty'].includes(caret(input))) return;
        if (nav.DIRECTIONS[key] && move(key)) event.preventDefault();
    }

    document.addEventListener('keydown', event => {
        // Sofa's app controls are local to this focused window, never global.
        const action = event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey &&
            ({ c: 'control-camera', m: 'control-mic', s: 'control-speaker' })[event.key.toLowerCase()];
        if (action && !event.defaultPrevented && !editing(event.target)) {
            const button = document.getElementById(action);
            if (button && !button.hidden && !button.disabled && button.getClientRects().length) {
                event.preventDefault();
                button.focus();
                if (!event.repeat) button.click();
            }
            return;
        }
        if (event.ctrlKey || event.altKey || event.metaKey || event.defaultPrevented) return;
        if (textField(event.target)) { textKey(event, event.target); return; }
        if (editing(event.target)) return;
        const current = document.activeElement;
        if (event.key === 'Escape') {
            // Back leaves the debug view: switch it off and return focus to its button.
            const debug = document.getElementById('control-debug');
            if (debug?.getAttribute('aria-pressed') === 'true' && (current === debug || current?.closest?.('#debug-stream'))) {
                event.preventDefault();
                if (!event.repeat) debug.click();
                debug.focus();
                memory = null;
            }
            return;
        }
        if (nav.DIRECTIONS[event.key]) { if (move(event.key)) event.preventDefault(); return; }
        if (event.key === 'Enter' || event.key === ' ') {
            // OK after Up put the highlight away brings it back without pressing the control.
            if (parked && !candidates().includes(current)) { if (unpark()) event.preventDefault(); return; }
            if (!current?.matches?.('button') || !candidates().includes(current)) return;
            event.preventDefault();
            if (!event.repeat) current.click();
        }
    });
})();
