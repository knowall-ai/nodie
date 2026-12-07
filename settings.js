const api = window.nodie, copy = window.NodieSettingsCopy;
const el = id => document.getElementById(id);
const make = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };

/** What the loaders last fetched, for the TV section list's status values (modules/settings-tv.js). */
const state = window.NodieSettingsState = {};
const publish = (key, value) => { state[key] = value; document.dispatchEvent(new CustomEvent('nodie-settings-data', { detail: key })); };
// Re-render a list only when its data changed, so a refresh does not take focus from the remote.
const seen = {};
const fresh = (key, data) => { const text = JSON.stringify(data); if (seen[key] === text) return false; seen[key] = text; return true; };

/**
 * Messages, choices and confirmations. The desktop window uses a <dialog>; the TV layout
 * (modules/settings-tv.js) replaces `choose` with its remote-operated overlay.
 */
let toastTimer;
const ui = window.NodieSettingsUi = {
    toast(text, kind = 'ok') {
        const box = el('toast') || document.body.appendChild(make('div', { id: 'toast', hidden: true }));
        box.setAttribute('role', 'status');
        box.textContent = text; box.dataset.kind = kind; box.hidden = false;
        clearTimeout(toastTimer); toastTimer = setTimeout(() => { box.hidden = true; }, kind === 'error' ? 6000 : 1800);
    },
    /** Resolves with the index of the chosen option, or -1 when dismissed. */
    choose({ title, message, options, index = 0 }) {
        return new Promise(resolve => {
            const dialog = make('dialog', { className: 'choice' }, make('h2', { textContent: title }));
            if (message) dialog.append(make('p', { textContent: message }));
            const buttons = options.map((label, i) => { const button = make('button', { type: 'button', textContent: label }); button.onclick = () => dialog.close(String(i)); return button; });
            dialog.append(make('div', { className: 'choice-options' }, ...buttons));
            dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue === '' ? -1 : Number(dialog.returnValue)); });
            document.body.append(dialog); dialog.showModal(); buttons[index]?.focus();
        });
    },
    /** A question whose two answers are the outcomes; the safe one comes first and is focused. */
    confirm(question, yes, no = 'Cancel') {
        // The question is the title; anything after it explains the consequence.
        const cut = question.indexOf('? ');
        return ui.choose({ title: cut < 0 ? question : question.slice(0, cut + 1), message: cut < 0 ? '' : question.slice(cut + 2), options: [no, yes], index: 0, confirm: true }).then(i => i === 1);
    }
};
const error = err => {
    const text = String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    el('settings-error').textContent = text; ui.toast(text, 'error');
};

/** Announcements held while Nodie is off screen: "2 waiting for you". Hidden when none. */
async function loadAnnouncementsWaiting() {
    const count = await api.announcementWaiting?.();
    const note = el('announcements-waiting');
    if (!note) return;
    note.hidden = !(count > 0);
    note.textContent = count > 0 ? `${count} waiting for you.` : '';
}

async function load() {
    const config = await api.getConfig();
    el('announcementsEnabled').checked = config.ANNOUNCEMENTS_ENABLED;
    el('announcementsAway').value = config.ANNOUNCEMENTS_AWAY;
    loadAnnouncementsWaiting().catch(() => {});
    el('curiosityLevel').value = config.CURIOSITY_LEVEL;
    el('avatarEnabled').checked = config.AVATAR_ENABLED;
    el('avatarIdleEnabled').checked = config.AVATAR_IDLE_ENABLED;
    loadRooms(config.NODIE_ROOM || '').catch(() => {});
    for (const [id, key] of Object.entries({ assistantName: 'ASSISTANT_NAME', unmuteBackendUrl: 'UNMUTE_BACKEND_URL', voiceModel: 'VOICE_MODEL', globalHotkey: 'GLOBAL_HOTKEY' })) el(id).value = config[key] || '';
    publish('config', config);
    curiosityNote();
    let lipSync = Boolean(config.MUSETALK_WS), known = true;
    if (config.AVATAR_ENABLED && config.VOICE_MODE === 'local') {
        try { lipSync = Boolean((await api.voiceHealth()).avatar?.lipSyncConfigured); } catch { known = false; }
    }
    el('avatarStatus').textContent = copy.avatarStatus({ shown: config.AVATAR_ENABLED, lipSync, known });
    render(await api.getSecurityStatus());
    await loadDiagnostics();
    await loadSpeakers();
}

/* Updates: one card per update; "See what will change" opens its plan inside the card, so the
   remote goes straight from the card to Install. Installing is approved by the main process's own
   dialog, so there is no second question here. */
let currentPlan, planFor = null, applying = false, lastStatus;
const planBox = el('update-plan');
const ipcText = err => String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
function showResult({ tone, text } = {}) {
    const box = el('update-result');
    box.textContent = text || ''; box.dataset.tone = tone || ''; box.hidden = !text;
}
function closePlan() {
    const card = planBox.closest('.update-card');
    planBox.hidden = true; currentPlan = null; planFor = null;
    el('sec-updates').append(planBox);
    if (card) card.querySelector('.update-actions').hidden = false;
    return card;
}
function render(status) {
    if (!status || typeof status !== 'object') return;
    lastStatus = status;
    publish('security', status);
    const summary = copy.updates(status);
    el('scan-status').textContent = summary.headline;
    el('scan-status').dataset.tone = summary.tone;
    el('scan-detail').textContent = summary.detail;
    el('scan').disabled = status.state === 'scanning' || applying;
    // While an update is being installed the list stays as it is; it is redrawn with the result.
    if (applying) return;
    el('update-others').replaceChildren(...summary.others.map(text => make('p', { textContent: text })));
    // Redraw the cards only when they changed, so a background check does not take the remote's place.
    if (!fresh('update-cards', summary.attention)) return;
    const open = planFor;
    if (planBox.parentNode !== el('sec-updates')) el('sec-updates').append(planBox);
    el('updates').replaceChildren(...summary.attention.map(item => {
        const card = copy.updateCard(item);
        const review = make('button', { type: 'button', textContent: 'See what will change' });
        review.onclick = () => reviewUpdate(item, node);
        // Dismissing only stops the reminders; the update stays listed until it is installed.
        const dismiss = make('button', { type: 'button', textContent: 'Stop reminding me' });
        dismiss.onclick = () => api.dismissUpdate(item.recommendationId).then(result => { render(result); ui.toast('Reminders off for this update'); }).catch(error);
        const node = make('div', { className: 'update-card' },
            make('div', { className: 'update-card-head' }, make('h3', { textContent: card.name }), make('span', { className: 'update-badge', textContent: card.badge })),
            ...(card.change ? [make('p', { className: 'update-change', textContent: card.change })] : []),
            make('p', { textContent: card.detail }),
            make('div', { className: 'update-actions' }, review, dismiss));
        node.dataset.kind = card.security ? 'security' : 'update';
        node.dataset.id = item.id;
        return node;
    }));
    // A plan stays open across a redraw while its update is still listed.
    const still = open && [...el('updates').children].find(node => node.dataset.id === open);
    if (still) { still.querySelector('.update-actions').hidden = true; still.append(planBox); planFor = open; }
    else if (open) closePlan();
}
async function reviewUpdate(item, card) {
    showResult();
    try {
        // The card's name goes with the plan, so two services of the same product stay told apart.
        const plan = { ...await api.reviewUpdate(item.id), displayName: item.displayName };
        if (planFor) closePlan();
        currentPlan = plan; planFor = item.id;
        const words = copy.updatePlan(plan);
        el('update-plan-title').textContent = words.heading;
        el('update-plan-intro').textContent = words.intro; el('update-plan-intro').hidden = !words.intro;
        el('update-plan-steps').replaceChildren(...words.steps.map(step => make('li', { textContent: step })));
        el('update-plan-note').textContent = words.note; el('update-plan-note').hidden = !words.note;
        el('update-progress').hidden = true;
        el('apply').textContent = words.action;
        card.querySelector('.update-actions').hidden = true;
        card.append(planBox); planBox.hidden = false;
        // Show the card's name with its plan, and put the remote on Install.
        card.scrollIntoView({ block: 'start' });
        el('apply').focus({ preventScroll: true });
        el('apply').scrollIntoView({ block: 'nearest' });
    } catch (err) { showResult(copy.updateFailure(ipcText(err), item)); }
}
el('scan').onclick = () => { showResult(); ui.toast('Checking…'); api.scanSecurity().then(render).catch(error); };
el('update-close').onclick = () => { const card = closePlan(); card?.querySelector('button')?.focus(); };
el('apply').onclick = async () => {
    if (!currentPlan || applying) return;
    const plan = currentPlan, progress = el('update-progress');
    applying = true;
    el('apply').disabled = el('update-close').disabled = el('scan').disabled = true;
    progress.hidden = false;
    progress.textContent = plan.executable ? 'Installing… This can take a few minutes. Keep Settings open to see how it went.' : 'Opening the update guide…';
    let result, failure;
    try { result = await api.applyUpdate(plan.id); }
    catch (err) { failure = copy.updateFailure(ipcText(err), plan); }
    applying = false;
    el('apply').disabled = el('update-close').disabled = false;
    if (result?.status === 'cancelled') {
        // Still approved by nobody: the plan stays open to try again.
        progress.textContent = copy.updateResult(result, plan).text;
        el('scan').disabled = lastStatus?.state === 'scanning';
        el('apply').focus();
        return;
    }
    closePlan();
    showResult(failure || copy.updateResult(result, plan));
    seen['update-cards'] = null;
    render(lastStatus);
    el('scan').focus();
};
api.onSecurityStatus(render);

/* System health */
async function loadDiagnostics() {
    const status = await api.getDiagnostics();
    publish('diagnostics', status);
    const summary = copy.health(status);
    el('diagnostics-headline').textContent = summary.headline;
    el('diagnostics-detail').textContent = summary.detail;
    el('diagnostics-items').replaceChildren(...summary.items.map(text => make('li', { textContent: text })));
    el('diagnostics-status').textContent = JSON.stringify(status, null, 2);
}
el('diagnostics-refresh').onclick = () => loadDiagnostics().then(() => ui.toast('Checked')).catch(error);

/* Connections: one row per integration in settings.html (data-connection = its id in lib/connections.js).
   The main process sends fixed codes only; the words come from settings-copy.js. */
function showConnection(row, item) {
    const status = copy.connectionStatus(item);
    const pill = row.querySelector('.connection-pill');
    pill.textContent = status.label; pill.dataset.tone = status.tone;
    row.querySelector('.connection-line').textContent = status.line;
}
/* Connection editors (lib/connection-store.js): Test, Set up / Change, Save, Remove. Keys and
   passwords go to the main process and never come back: a saved one only shows as "Saved". */
const editors = {};
function showConnectionResult(node, result) {
    const words = copy.connectionResult(result);
    node.textContent = words.text; node.dataset.tone = words.tone; node.hidden = false;
}
function editorInput(id) {
    const input = {};
    for (const field of editors[id].type.fields) input[field.key] = el(`conn-${id}-${field.key}`).value;
    return input;
}
async function fillEditor(id) {
    const editor = editors[id], settings = await api.connectionSettings(id);
    editor.saved = settings.saved;
    for (const field of editor.type.fields) {
        const input = el(`conn-${id}-${field.key}`);
        if (field.kind === 'secret' || field.kind === 'certificate') {
            input.value = '';
            input.placeholder = settings.secrets[field.key] ? 'Saved. Leave blank to keep it' : (field.placeholder || '');
        } else input.value = settings.values[field.key] || '';
    }
    editor.edit.textContent = settings.saved ? 'Change' : 'Set up';
    editor.edit.hidden = !editor.form.hidden;
    editor.test.hidden = !settings.saved && editor.form.hidden;
    editor.remove.hidden = !settings.saved;
    editor.save.disabled = !settings.secureStorage;
    editor.keyring.hidden = settings.secureStorage;
}
async function connectionAction(id, action) {
    const editor = editors[id];
    if (editor.busy) return;
    if (action === 'remove' && !await ui.confirm('Remove this connection? Nodie stops using it, and its saved key is deleted.', 'Remove', 'Keep')) return;
    editor.busy = true;
    const buttons = [editor.test, editor.save, editor.remove, editor.edit];
    buttons.forEach(button => { button.disabled = true; });
    editor.result.hidden = false; editor.result.dataset.tone = 'unknown';
    editor.result.textContent = action === 'test' ? 'Testing…' : action === 'save' ? 'Saving…' : 'Removing…';
    let result;
    try {
        result = action === 'test' ? await api.testConnection(id, editorInput(id)) : action === 'save' ? await api.saveConnection(id, editorInput(id)) : await api.removeConnection(id);
    } catch { result = { code: 'failed' }; }
    editor.busy = false;
    buttons.forEach(button => { button.disabled = false; });
    showConnectionResult(editor.result, result);
    if (['saved', 'removed'].includes(result.code)) { editor.form.hidden = true; await fillEditor(id).catch(() => {}); loadConnections().catch(() => {}); }
}
function buildEditor(type) {
    const row = document.querySelector(`#connections-list [data-connection="${type.id}"]`);
    if (!row || editors[type.id]) return;
    const button = (text, className) => make('button', { type: 'button', textContent: text, className });
    const editor = editors[type.id] = { type, test: button('Test', 'connection-test'), edit: button('Set up', 'connection-edit'), save: button('Save', 'btn-primary'), remove: button('Remove', 'connection-remove'), cancel: button('Cancel', 'connection-cancel') };
    editor.save.id = `conn-${type.id}-save`;
    editor.result = make('p', { className: 'connection-result', hidden: true }); editor.result.setAttribute('role', 'status');
    editor.keyring = make('p', { className: 'note', hidden: true, textContent: "This computer has no keyring Nodie can use, so keys and passwords can't be saved here." });
    const fields = type.fields.map(field => {
        const id = `conn-${type.id}-${field.key}`;
        const input = field.kind === 'certificate' ? make('textarea', { id, rows: 4, spellcheck: false }) : make('input', { id, type: field.kind === 'secret' ? 'password' : field.kind === 'address' ? 'url' : 'text', spellcheck: false, autocomplete: field.kind === 'secret' ? 'new-password' : 'off' });
        if (field.placeholder) input.placeholder = field.placeholder;
        input.dataset.tvSubmit = editor.save.id;
        const label = make('div', { className: 'setting-label' }, make('h3', {}, make('label', { htmlFor: id, textContent: field.label })));
        if (field.help) label.append(make('p', { textContent: field.help }));
        return make('div', { className: 'setting-row' }, label, input);
    });
    editor.form = make('div', { className: 'connection-form', hidden: true }, ...fields, editor.keyring, make('div', { className: 'connection-form-actions' }, editor.save, editor.cancel));
    row.append(make('div', { className: 'connection-actions' }, editor.test, editor.edit, editor.remove), editor.form, editor.result);
    editor.test.onclick = () => connectionAction(type.id, 'test');
    editor.save.onclick = () => connectionAction(type.id, 'save');
    editor.remove.onclick = () => connectionAction(type.id, 'remove');
    editor.edit.onclick = () => { editor.form.hidden = false; editor.test.hidden = false; editor.edit.hidden = true; el(`conn-${type.id}-${type.fields[0].key}`).focus(); };
    editor.cancel.onclick = () => { editor.form.hidden = true; editor.edit.hidden = false; editor.result.hidden = true; fillEditor(type.id).catch(() => {}); editor.edit.focus(); };
    fillEditor(type.id).catch(() => {});
}
async function loadEditors() {
    if (!api.connectionTypes) return;
    for (const type of await api.connectionTypes()) buildEditor(type);
}
el('connections-apply').onclick = async () => {
    const button = el('connections-apply'), note = el('connections-apply-result');
    button.disabled = true;
    let result;
    try { result = await api.applyConnections(); } catch { result = { code: 'failed' }; }
    button.disabled = false;
    showConnectionResult(note, result);
    loadConnections().catch(() => {});
};

async function loadConnections() {
    if (!api.connectionsStatus) return;
    const rows = [...document.querySelectorAll('#connections-list [data-connection]')];
    try {
        const status = await api.connectionsStatus();
        publish('connections', status.items);
        for (const row of rows) showConnection(row, status.items.find(item => item.id === row.dataset.connection) || { id: row.dataset.connection, state: 'unknown' });
        el('connections-checked').textContent = `Checked ${copy.when(status.checkedAt)}.`;
        el('connections-apply-box').hidden = status.mode !== 'unmute' || !api.applyConnections;
    } catch {
        publish('connections', null);
        for (const row of rows) showConnection(row, { id: row.dataset.connection, state: 'unknown' });
        el('connections-checked').textContent = "Nodie couldn't check her connections just now.";
    }
}

/* Recent conversation */
el('clear-history').onclick = async () => {
    if (!await ui.confirm("Clear the recent conversation? Nodie's long-term memories are kept.", 'Clear', 'Keep')) return;
    api.clearHistory().then(() => ui.toast('Cleared')).catch(error);
};

/* Desktop Save / Cancel (the TV saves each change as it is made) */
el('cancel').onclick = () => window.close();
el('save').onclick = async () => {
    el('settings-error').textContent = '';
    el('save').disabled = true;
    try { await api.saveSettings({ ANNOUNCEMENTS_ENABLED: el('announcementsEnabled').checked, ANNOUNCEMENTS_AWAY: el('announcementsAway').value, CURIOSITY_LEVEL: el('curiosityLevel').value, AVATAR_ENABLED: el('avatarEnabled').checked, AVATAR_IDLE_ENABLED: el('avatarIdleEnabled').checked, NODIE_ROOM: el('room').value, ASSISTANT_NAME: el('assistantName').value, UNMUTE_BACKEND_URL: el('unmuteBackendUrl').value, VOICE_MODEL: el('voiceModel').value, GLOBAL_HOTKEY: el('globalHotkey').value }); window.close(); }
    catch (err) { error(err); }
    finally { el('save').disabled = false; }
};

/* People: one row per person; choosing it offers what can be done with them. */
let refocus = null;
/**
 * @param {HTMLElement} list  container to fill
 * @param {Array} profiles    learned voices or faces
 * @param {object} words      { verb: 'heard', thing: 'voice', empty, forgetQuestion(name) }
 * @param {object} calls      { edit(id, nameOrNull), merge(fromId, intoId), reload() }
 */
function renderPeople(list, profiles, words, calls) {
    list.replaceChildren();
    if (!profiles.length) { list.append(make('p', { textContent: words.empty })); return; }
    const run = (id, work) => { refocus = id; return work().then(calls.reload).catch(error).finally(() => { refocus = null; }); };
    for (const profile of profiles) {
        const name = copy.personName(profile);
        const row = make('button', { type: 'button', className: 'person-row', textContent: copy.personLine(profile, words.verb) });
        row.dataset.id = profile.id;
        const others = profiles.filter(other => other.id !== profile.id);
        const actions = [
            ['Rename', () => rename(row, profile.name || '', value => run(profile.id, () => calls.edit(profile.id, value)))],
            ...(others.length ? [['Same person as…', async () => {
                const i = await ui.choose({ title: `${name} is the same person as…`, options: others.map(other => copy.personLine(other, words.verb)) });
                if (i < 0) return;
                const keep = others[i];
                if (await ui.confirm(`Join ${name} and ${copy.personName(keep)}? The name "${copy.personName(keep)}" is kept. This can't be undone.`, 'Join', 'Keep separate')) run(keep.id, () => calls.merge(profile.id, keep.id));
            }]] : []),
            [`Forget this ${words.thing}`, async () => { if (await ui.confirm(words.forgetQuestion(profile.name), 'Forget', 'Keep')) run(null, () => calls.edit(profile.id, null)); }]
        ];
        row.onclick = async () => { const i = await ui.choose({ title: name, options: actions.map(([label]) => label) }); if (i >= 0) actions[i][1](); };
        list.append(row);
    }
    const target = refocus && [...list.querySelectorAll('.person-row')].find(row => row.dataset.id === refocus);
    refocus = null;
    target?.focus();
}
/** A name field under the row. Enter (OK on the TV) or Save keeps it; Escape or Cancel puts the row back. */
function rename(row, current, save) {
    row.parentElement.querySelector('.rename')?.remove();
    const input = make('input', { type: 'text', value: current, placeholder: 'Name', maxLength: 80 });
    input.setAttribute('aria-label', 'Name');
    const close = () => { editor.remove(); row.focus(); };
    const submit = make('button', { type: 'button', textContent: 'Save' });
    submit.onclick = () => { editor.remove(); row.focus(); save(input.value); };
    const cancel = make('button', { type: 'button', textContent: 'Cancel' });
    cancel.onclick = close;
    const editor = make('div', { className: 'rename' }, input, submit, cancel);
    input.addEventListener('keydown', event => {
        // The TV layout routes OK and Back itself.
        if (document.documentElement.classList.contains('tv')) return;
        // Handled here: otherwise the same Enter goes on to press the row that takes focus next.
        if (event.key === 'Enter') { event.preventDefault(); submit.click(); } else if (event.key === 'Escape') { event.preventDefault(); close(); }
    });
    row.after(editor);
    input.focus(); input.select();
}
const switchHandler = (id, statusId, set, reload) => async () => {
    const input = el(id), previous = !input.checked; input.disabled = true;
    try { await set(input.checked); await reload(); }
    catch (err) { input.checked = previous; error(err); try { await reload(); } catch { el(statusId).textContent = "Nodie can't tell whether this is on right now."; } }
    finally { input.disabled = false; }
};

/* Voices */
async function loadSpeakers() {
    const status = await api.speakerStatus();
    publish('speakers', status);
    el('speaker-enabled').checked = status.enabled;
    el('speaker-status').textContent = status.enabled ? 'On. To add yourself, say: "Nodie, add my voice".' : 'Off. Nodie is not learning voices.';
    el('speaker-forget').hidden = !status.profiles.length;
    if (!fresh('speakers', status)) return;
    renderPeople(el('speaker-profiles'), status.profiles, {
        verb: 'heard', thing: 'voice', empty: "Nodie doesn't know anyone's voice yet.",
        forgetQuestion: name => `Forget ${name ? `${name}'s` : 'this'} voice? Nodie will still remember what you've talked about.`
    }, { edit: (id, name) => api.speakerEdit(id, name), merge: (from, into) => api.speakerMerge(from, into), reload: loadSpeakers });
}
el('speaker-enabled').onchange = switchHandler('speaker-enabled', 'speaker-status', on => api.speakerEnabled(on), loadSpeakers);
/* The room Nodie is in: Home Assistant areas that have lights she is allowed to change. */
async function loadRooms(current) {
    const select = el('room'), note = el('room-note');
    const fill = rooms => {
        // The saved room stays listed even when Home Assistant cannot be asked just now.
        const names = [...new Set([...rooms, current].filter(Boolean))];
        select.replaceChildren(select.options[0], ...names.map(name => make('option', { value: name, textContent: name })));
        select.value = current;
    };
    fill([]);
    const found = await api.roomOptions();
    fill(found.rooms);
    note.textContent = !found.configured ? "Home Assistant isn't set up on this computer, so there are no rooms to choose."
        : found.unreachable ? "Home Assistant isn't answering just now."
        : !found.rooms.length ? 'Home Assistant has no rooms with lights Nodie can change.' : '';
    note.hidden = !note.textContent;
}

// Guided enrolment runs in the avatar window; Settings closes and the guide takes the screen.
el('enrol-person').onclick = () => api.openEnrolment('both').catch(error);
el('enrol-face').onclick = () => api.openEnrolment('face').catch(error);
el('speaker-forget').onclick = async () => {
    if (await ui.confirm("Forget every voice and stop recognising voices? Nodie will still remember what you've talked about.", 'Forget all', 'Keep')) api.speakerForget().then(loadSpeakers).catch(error);
};

/* Faces */
async function loadFaces() {
    const status = await api.faceStatus();
    publish('faces', status);
    el('face-enabled').checked = status.enabled;
    el('face-status').textContent = status.enabled ? 'On. To add yourself, stand in view and say: "Nodie, add my face".' : 'Off. Nodie is not learning faces.';
    el('face-forget').hidden = !status.profiles.length;
    if (!fresh('faces', status)) return;
    renderPeople(el('face-profiles'), status.profiles, {
        verb: 'seen', thing: 'face', empty: "Nodie doesn't know anyone's face yet.",
        forgetQuestion: name => `Forget ${name ? `${name}'s` : 'this'} face?`
    }, { edit: (id, name) => api.faceEdit(id, name), merge: (from, into) => api.faceMerge(from, into), reload: loadFaces });
}
el('face-enabled').onchange = switchHandler('face-enabled', 'face-status', on => api.faceEnabled(on), loadFaces);
el('face-forget').onclick = async () => {
    if (await ui.confirm('Forget every face and stop recognising faces?', 'Forget all', 'Keep')) api.faceForget().then(loadFaces).catch(error);
};

/* Activity log */
async function loadJournal() {
    const data = await api.listJournal();
    publish('journal', data);
    el('journal-retention').value = String(data.retentionDays);
    el('journal-enabled').checked = data.enabled;
    const count = copy.plural(data.events.length, 'note');
    el('journal-status').textContent = data.events.length ? `${copy.capital(count)} so far.` : 'Nothing noted yet.';
    el('journal-clear').disabled = !data.events.length;
    el('journal-count').textContent = !data.events.length ? 'Nothing noted yet.' : data.events.length > 100 ? `${copy.capital(count)}. Showing the latest 100.` : `${copy.capital(count)}, newest first.`;
    curiosityNote();
    if (!fresh('journal', data.events)) return;
    el('journal-events').replaceChildren(...data.events.slice(-100).reverse().map(event => make('li', { textContent: copy.journalLine(event) })));
}
el('journal-clear').onclick = async () => {
    if (await ui.confirm("Delete every note in the log? This can't be undone.", 'Delete', 'Keep')) api.clearJournal().then(loadJournal).then(() => ui.toast('Cleared')).catch(error);
};
el('journal-enabled').onchange = () => api.journalEnabled(el('journal-enabled').checked).then(loadJournal).catch(error);
el('journal-retention').onchange = () => api.journalRetention(Number(el('journal-retention').value)).then(loadJournal).catch(error);

/* Questions: say why nothing will happen when the log they depend on is off. */
function curiosityNote() {
    const blocked = el('curiosityLevel').value !== 'off' && state.journal && !state.journal.enabled;
    el('curiosity-note').hidden = !blocked;
    el('curiosity-note').textContent = blocked ? 'Not working yet: turn on the activity log in Privacy.' : '';
}
el('curiosityLevel').addEventListener('change', curiosityNote);

/* Match voices and faces */
let personChoices;
async function loadPeople() {
    const data = await api.personOptions(); personChoices = data;
    publish('people', data);
    const fill = (id, rows, empty, label) => {
        const input = el(id), value = input.value;
        input.replaceChildren(make('option', { value: '', textContent: empty }), ...rows.map(row => make('option', { value: String(row.id), textContent: label(row) })));
        if ([...input.options].some(option => option.value === value)) input.value = value;
    };
    fill('person-existing', data.people, 'Someone new', person => person.name);
    fill('person-face', data.faces, 'None', face => copy.personLine(face, 'seen'));
    fill('person-voice', data.voices, 'None', voice => copy.personLine(voice, 'heard'));
    fill('person-memory', [...new Map([...data.memories, ...data.people.map(person => person.memory).filter(Boolean)].map(memory => [memory.id, memory])).values()], 'None', memory => memory.name);
    el('people-status').textContent = data.memoryAvailable ? 'Pick the voice and face that belong to this person.' : "Nodie's long-term memory is offline. You can still match voices and faces.";
    if (!fresh('people', data.people)) return;
    el('people-list').replaceChildren(...data.people.map(person => {
        const row = make('button', { type: 'button', className: 'person-row', textContent: copy.linkedLine(person) });
        row.onclick = async () => {
            if (await ui.choose({ title: person.name, options: ['Separate voice and face'] }) !== 0) return;
            if (await ui.confirm(`Separate ${person.name}'s voice and face? Nodie keeps both, but treats them as two people.`, 'Separate', 'Keep together')) api.removePerson(person.id).then(loadPeople).catch(error);
        };
        return row;
    }));
}
el('person-existing').onchange = () => {
    const person = personChoices?.people.find(p => p.id === el('person-existing').value);
    el('person-name').value = person?.name || ''; el('person-memory').value = person?.memory ? String(person.memory.id) : '';
};
el('person-save').onclick = async () => {
    const button = el('person-save'); button.disabled = true;
    try {
        await api.savePerson({ id: el('person-existing').value || null, name: el('person-name').value, faceId: el('person-face').value || null, voiceId: el('person-voice').value || null, memoryId: el('person-memory').value === '' ? null : Number(el('person-memory').value) });
        await loadPeople(); ui.toast('Saved');
    } catch (err) { error(err); }
    finally { button.disabled = false; }
};

/* There are no Refresh buttons: a section reloads when it is opened (TV) or the window regains focus (desktop). */
const RELOAD = { 'sec-voices': [loadSpeakers], 'sec-faces': [loadFaces], 'sec-privacy': [loadJournal], 'sec-log': [loadJournal], 'sec-questions': [loadJournal], 'sec-match': [loadPeople], 'sec-health': [loadDiagnostics], 'sec-connections': [loadConnections], 'sec-memory': [() => loadMemory(true)] };
document.addEventListener('nodie-section-open', event => { for (const reload of RELOAD[event.detail] || []) reload().catch(error); });
window.addEventListener('focus', () => {
    if (document.documentElement.classList.contains('tv')) return;
    for (const reload of [loadSpeakers, loadFaces, loadJournal, loadPeople, loadDiagnostics, loadMemory, loadConnections]) reload().catch(() => {});
});

load().catch(error);
loadFaces().catch(error);
loadJournal().catch(error);
loadPeople().catch(error);
loadConnections().catch(() => {});
loadEditors().catch(() => {});

// Memory connection (desktop only). Credentials use dedicated Settings-only IPC, never public configuration.
async function loadMemoryConnection() {
    if (!api.memorySettings) return;
    const status = await api.memorySettings();
    for (const field of ['uri', 'database', 'username']) el('brain-' + field).value = status[field];
    el('brain-password').value = '';
    el('brain-password').placeholder = status.hasPassword ? 'Saved. Leave blank to keep it' : status.legacyImport ? "Blank: use the setup file's" : 'Password';
    el('brain-save').disabled = !status.secureStorage;
    el('brain-password-help').textContent = status.secureStorage ? "Kept in this computer's keyring, and only reused for the same address, database and username." : "This computer has no keyring Nodie can use, so a password can't be saved here.";
    el('brain-warning').textContent = status.warning || ''; el('brain-warning').hidden = !status.warning;
    el('brain-reset').disabled = status.mode === 'legacy';
    el('brain-status').textContent = status.mode === 'legacy' ? 'Using the setup file.' : 'Using the connection saved here.';
}
let memoryBusy = false;
async function memoryAction(action) {
    if (memoryBusy) return;
    memoryBusy = true;
    const fields = ['uri', 'database', 'username', 'password'], buttons = ['brain-test', 'brain-save', 'brain-reset'];
    const input = Object.fromEntries(fields.map(field => [field, el('brain-' + field).value]));
    for (const field of fields) el('brain-' + field).disabled = true;
    for (const id of buttons) el(id).disabled = true;
    el('brain-status').textContent = action === 'test' ? 'Testing…' : 'Saving…';
    let message = '';
    try {
        if (action === 'test') message = (await api.testMemoryConnection(input)).message;
        else {
            let removeFromFile = false;
            if (action === 'save') {
                // The setup file may belong to another program: only take the password out when asked to.
                const offer = await api.memoryRemovalOffer?.(input);
                if (offer?.file) removeFromFile = await ui.confirm(`Remove the password from ${offer.file}? Other programs using that file will need it set another way.`, 'Remove it', 'Leave it');
            }
            const result = action === 'save' ? await api.saveMemoryConnection(input, { removeFromFile }) : await api.resetMemoryConnection();
            message = action === 'reset' ? 'Back to the setup file. Restart Nodie to use it.'
                : result?.removedFromFile ? 'Saved, and the password was taken out of the setup file. Restart Nodie to use it.'
                : result?.keptInFile ? 'Saved. The setup file still has the password in plain text. Restart Nodie to use it.'
                : 'Saved. Restart Nodie to use it.';
        }
    } catch (err) { message = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '') || "Nodie couldn't do that right now."; }
    finally {
        memoryBusy = false;
        for (const field of fields) el('brain-' + field).disabled = false;
        for (const id of buttons) el(id).disabled = false;
        try { await loadMemoryConnection(); } catch { /* Keep the action result visible. */ }
        el('brain-password').value = '';
        el('brain-status').textContent = message;
    }
}
for (const action of ['test', 'save', 'reset']) el('brain-' + action).onclick = () => memoryAction(action);
loadMemoryConnection().catch(() => { el('brain-status').textContent = "Nodie can't show the memory connection right now."; });

// Memory (read-only overview): counts, and on the desktop only, the latest names and a name search.
const memoryItem = (text, detail) => make('li', {}, text, detail ? make('span', { className: 'memory-detail', textContent: detail }) : '');
const memoryStat = (value, label) => make('div', { className: 'memory-stat' }, make('strong', { textContent: value.toLocaleString() }), make('span', { textContent: label }));
// The TV is a shared screen: memory names are never put on it.
const namesShown = () => !document.documentElement.classList.contains('tv');
async function loadMemory(refresh = false) {
    const status = el('memory-status'), version = el('memory-version');
    try {
        const data = await api.memoryOverview(refresh);
        publish('memory', data);
        const connected = data.status === 'connected';
        status.dataset.state = connected ? 'ok' : 'off';
        status.firstChild.textContent = connected ? (data.total ? `${data.total.toLocaleString()} ${data.total === 1 ? 'memory' : 'memories'}` : 'Nothing remembered yet.') : "Nodie can't reach her memory right now.";
        version.textContent = connected && data.version ? ` Memory service v${data.version}` : ''; version.hidden = !version.textContent;
        el('memory-reason').textContent = connected ? '' : data.reason || ''; el('memory-reason').hidden = connected || !data.reason;
        el('memory-search-box').hidden = !connected || !namesShown();
        // Big numbers: the three largest kinds, then the links between memories.
        const tiles = connected && data.total ? data.labels.slice(0, 3).map(l => memoryStat(l.count, l.text.replace(/^\d+ /, ''))) : [];
        if (connected && data.total && data.relationships) tiles.push(memoryStat(data.relationships, data.relationships === 1 ? 'link' : 'links'));
        el('memory-stats').replaceChildren(...tiles);
        const lines = [];
        if (data.labels.length > 3) lines.push(['All kinds', data.labels.map(l => l.text).join(' · ')]);
        // Each item already says "link" ("1 link: works at"), so this line has no title.
        if (data.relationshipTypes.length) lines.push([null, data.relationshipTypes.map(r => r.text).join(' · ')]);
        el('memory-breakdown').replaceChildren(...lines.map(([title, text]) => title ? make('p', {}, make('b', { textContent: `${title}: ` }), text) : make('p', { textContent: text })));
        const recent = namesShown() ? data.recent : [];
        el('memory-recent-title').hidden = !recent.length;
        el('memory-recent').replaceChildren(...recent.map(m => memoryItem(m.name, [m.label, m.ago].filter(Boolean).join(' · '))));
    } catch {
        publish('memory', null);
        status.dataset.state = 'off'; status.firstChild.textContent = "Nodie can't check her memory right now."; version.hidden = true;
        el('memory-reason').hidden = true; el('memory-search-box').hidden = true;
        el('memory-stats').replaceChildren(); el('memory-breakdown').replaceChildren(); el('memory-recent').replaceChildren(); el('memory-recent-title').hidden = true;
    }
}
async function searchMemory() {
    const query = el('memory-search').value.trim();
    if (!query) { el('memory-search-status').textContent = ''; el('memory-results').replaceChildren(); return; }
    el('memory-search-status').textContent = 'Looking…';
    try {
        const result = await api.memorySearch(query);
        el('memory-search-status').textContent = result.status !== 'ok' ? result.reason || "Nodie can't search her memory right now." : result.matches.length ? `${copy.capital(copy.plural(result.matches.length, 'match', 'matches'))}.` : 'Nothing found.';
        el('memory-results').replaceChildren(...result.matches.map(m => memoryItem(m.name, m.label)));
    } catch { el('memory-search-status').textContent = "Nodie can't search her memory right now."; el('memory-results').replaceChildren(); }
}
el('memory-search-go').onclick = () => searchMemory();
el('memory-search').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); searchMemory(); } });
loadMemory().catch(() => {});
