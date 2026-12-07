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

/** "Hey Nodie" wake word: whether the microphone is listening for it now, and why not. Codes only. */
async function loadWakeWordStatus() {
    const note = el('wake-word-status');
    if (!note || !api.wakeWordStatus) return;
    note.textContent = window.NodieSettingsCopy?.wakeWordStatus?.(await api.wakeWordStatus()) || '';
}
setInterval(() => { if (!document.hidden) loadWakeWordStatus().catch(() => {}); }, 5000);
el('wakeWord').addEventListener('change', () => setTimeout(() => loadWakeWordStatus().catch(() => {}), 800));

/** "Listening on 127.0.0.1:8798. Last heard from Sonarr 5 minutes ago." Never titles. */
async function loadMediaStatus() {
    const note = el('media-announcements-status');
    if (!note || !api.mediaAnnouncementsStatus) return;
    note.textContent = window.NodieSettingsCopy?.mediaStatus?.(await api.mediaAnnouncementsStatus(), Date.now()) || '';
}
setInterval(() => { if (!document.hidden) loadMediaStatus().catch(() => {}); }, 10000);
el('mediaAnnouncementsEnabled').addEventListener('change', () => setTimeout(() => loadMediaStatus().catch(() => {}), 800));
/* Theme: the choices and each theme's own options come from lib/themes.js. */
const themes = window.NodieThemes;
el('theme').append(...themes.CHOICES.map(id => make('option', { value: id, textContent: id === themes.AUTOMATIC ? 'Automatic (seasonal)' : themes.byId(id).name })));
el('theme-options').append(...themes.options().map(option => {
    const select = make('select', { id: option.alias }, ...option.choices.map(choice => make('option', { value: choice.id, textContent: choice.name })));
    select.dataset.title = option.title;
    const row = make('div', { className: 'setting-row', hidden: true }, make('div', { className: 'setting-label' }, make('h3', {}, make('label', { htmlFor: option.alias, textContent: option.title })), make('p', { textContent: option.description })), select);
    row.dataset.themeOption = option.alias;
    return row;
}));
/** A theme's options show only while it shows: chosen, or in its season under Automatic. Hidden until the config loads. */
function themeOptionRows() {
    const shown = themes.optionsShown(el('theme').value);
    for (const row of el('theme-options').children) row.hidden = !shown.includes(row.dataset.themeOption);
}
el('theme').addEventListener('change', themeOptionRows);
// The TV layout puts the theme back when it could not be saved (modules/settings-tv.js).
el('theme').addEventListener('nodie-reverted', themeOptionRows);

/* YouTube channels: one row each, with its own on/off switch and Remove. Adding needs typing (desktop or Sofa's keyboard). */
function renderYouTube(info) {
    const list = el('youtube-channels');
    if (!list || !info) return;
    list.replaceChildren(...info.channels.map(channel => {
        const box = make('input', { type: 'checkbox', checked: channel.enabled, id: `youtube-${channel.id}` });
        box.setAttribute('aria-label', `Announce new videos from ${channel.name}`);
        box.onchange = () => api.youtubeEnable(channel.id, box.checked).then(renderYouTube).then(() => ui.toast('Saved')).catch(err => { box.checked = !box.checked; error(err); });
        const remove = make('button', { type: 'button', textContent: 'Remove' });
        remove.onclick = async () => {
            if (!await ui.confirm(`Stop following ${channel.name}?`, 'Remove', 'Keep')) return;
            api.youtubeRemove(channel.id).then(renderYouTube).then(() => ui.toast('Removed')).catch(error);
        };
        return make('li', { className: 'setting-row youtube-channel' }, make('div', { className: 'setting-label' }, make('h3', {}, make('label', { htmlFor: box.id, textContent: channel.name }))), box, make('span', { className: 'tv-state' }), remove);
    }));
    el('youtube-status').textContent = info.channels.length ? '' : 'No channels yet.';
}
async function loadYouTube() { if (api.youtubeChannels) renderYouTube(await api.youtubeChannels()); }
async function addYouTube() {
    const input = el('youtube-add-input'), button = el('youtube-add'), value = input.value.trim();
    if (!value) return;
    button.disabled = true; el('youtube-status').textContent = 'Looking it up…';
    try { renderYouTube(await api.youtubeAdd(value)); input.value = ''; ui.toast('Added'); }
    catch (err) { el('youtube-status').textContent = String(err?.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); }
    finally { button.disabled = false; }
}
el('youtube-add').onclick = () => addYouTube();
el('youtube-add-input').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); addYouTube(); } });

async function load() {
    const config = await api.getConfig();
    el('announcementsEnabled').checked = config.ANNOUNCEMENTS_ENABLED;
    el('mediaAnnouncementsEnabled').checked = config.MEDIA_ANNOUNCEMENTS_ENABLED;
    el('announcementsAway').value = config.ANNOUNCEMENTS_AWAY;
    loadAnnouncementsWaiting().catch(() => {});
    loadMediaStatus().catch(() => {});
    el('youtubeAnnouncementsEnabled').checked = config.YOUTUBE_ANNOUNCEMENTS_ENABLED;
    el('youtubeSkipShorts').checked = config.YOUTUBE_SKIP_SHORTS;
    loadYouTube().catch(() => {});
    el('curiosityLevel').value = config.CURIOSITY_LEVEL;
    el('thinkMode').value = config.THINK_MODE;
    el('wakeWord').value = config.WAKE_WORD;
    loadWakeWordStatus().catch(() => {});
    el('avatarEnabled').checked = config.AVATAR_ENABLED;
    el('avatarIdleEnabled').checked = config.AVATAR_IDLE_ENABLED;
    el('theme').value = config.THEME;
    for (const option of themes.options()) el(option.alias).value = config[option.key];
    themeOptionRows();
    loadRooms(config.NODIE_ROOM || '').catch(() => {});
    loadMicrophones(config.MICROPHONE_DEVICE || '').catch(() => {});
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

/* Connections: one row per connection manifest (unmute-service/connections), data-connection = its id.
   Rows with a form of their own (voice, memory) are in settings.html; every other row is built here
   from its manifest. The main process sends fixed codes only; the words come from settings-copy.js
   and the row's own `copy`. */
const connectionTypes = new Map();
function connectionRow(type) {
    const how = make('p', { className: 'connection-how' });
    how.append(type.docSection ? `How to set up: see “${type.docSection}” in ` : 'How to set up: see ', make('code', { textContent: type.doc || 'README.md' }), " in Nodie's folder.");
    const line = make('p', { className: 'connection-line' }); line.setAttribute('role', 'status');
    const row = make('li', { className: 'connection' },
        make('div', { className: 'connection-head' }, make('h3', { textContent: type.name }), make('span', { className: 'connection-pill', textContent: 'Checking…' })),
        make('p', { className: 'connection-desc', textContent: type.description }), line, how);
    row.dataset.connection = type.id;
    row.querySelector('.connection-pill').dataset.tone = 'unknown';
    return row;
}
let typesLoaded = null;
function loadTypes() {
    typesLoaded ||= (async () => {
        if (!api.connectionTypes) return;
        const list = el('connections-list');
        for (const type of await api.connectionTypes()) {
            connectionTypes.set(type.id, type);
            // Before the rows that are not manifests (Google account), which stay last.
            if (!list.querySelector(`[data-connection="${type.id}"]`)) list.insertBefore(connectionRow(type), list.querySelector('[data-connection-local]'));
        }
    })().catch(() => { typesLoaded = null; });
    return typesLoaded;
}
function showConnection(row, item) {
    const status = copy.connectionStatus(item, connectionTypes.get(row.dataset.connection)?.copy);
    const pill = row.querySelector('.connection-pill');
    pill.textContent = status.label; pill.dataset.tone = status.tone;
    row.querySelector('.connection-line').textContent = status.line;
}
/* Connection editors (lib/connection-store.js): Test, Set up / Change, Save, Remove. Keys and
   passwords go to the main process and never come back: a saved one only shows as "Saved". */
const editors = {};
function showConnectionResult(node, result, id) {
    // A connection's own sentences (its manifest's copy.results); the shared ones otherwise.
    const words = copy.connectionResult(result, id ? connectionTypes.get(id)?.copy : undefined);
    node.textContent = words.text; node.dataset.tone = words.tone; node.hidden = false;
}
// Form controls for the manifest field kinds the shared form shows (helpers.cjs FORM_KINDS). Values go to the main process as text.
const INPUT_TYPES = { secret: 'password', address: 'url', url: 'url', number: 'number', integer: 'number', boolean: 'checkbox', time: 'time' };
function editorInput(id) {
    const input = {};
    for (const field of editors[id].type.fields) { const node = el(`conn-${id}-${field.key}`); input[field.key] = field.kind === 'boolean' ? String(node.checked) : node.value; }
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
        } else if (field.kind === 'boolean') input.checked = settings.values[field.key] === 'true';
        else input.value = settings.values[field.key] ?? '';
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
    if (action === 'remove' && !await ui.confirm(copy.connectionRemoveQuestion(!el('connections-apply-box').hidden), 'Remove', 'Keep')) return;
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
    showConnectionResult(editor.result, result, id);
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
        const input = field.kind === 'certificate' ? make('textarea', { id, rows: 4, spellcheck: false })
            : field.kind === 'list' ? make('textarea', { id, rows: 3, spellcheck: false, className: 'connection-list' })
            : field.kind === 'enum' ? make('select', { id }, ...(field.required ? [] : [make('option', { value: '', textContent: '' })]), ...field.values.map(value => make('option', { value, textContent: value })))
            : make('input', { id, type: INPUT_TYPES[field.kind] || 'text', spellcheck: false, autocomplete: field.kind === 'secret' ? 'new-password' : 'off' });
        if (field.min !== undefined) input.min = field.min;
        if (field.max !== undefined) input.max = field.max;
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
    await loadTypes();
    for (const type of connectionTypes.values()) if (type.editable) buildEditor(type);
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
    await loadTypes();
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
    try { await api.saveSettings({ ANNOUNCEMENTS_ENABLED: el('announcementsEnabled').checked, ANNOUNCEMENTS_AWAY: el('announcementsAway').value, MEDIA_ANNOUNCEMENTS_ENABLED: el('mediaAnnouncementsEnabled').checked, YOUTUBE_ANNOUNCEMENTS_ENABLED: el('youtubeAnnouncementsEnabled').checked, YOUTUBE_SKIP_SHORTS: el('youtubeSkipShorts').checked, CURIOSITY_LEVEL: el('curiosityLevel').value, THINK_MODE: el('thinkMode').value, WAKE_WORD: el('wakeWord').value, MICROPHONE_DEVICE: el('microphoneDevice').value, AVATAR_ENABLED: el('avatarEnabled').checked, AVATAR_IDLE_ENABLED: el('avatarIdleEnabled').checked, THEME: el('theme').value, ...Object.fromEntries(themes.options().map(option => [option.key, el(option.alias).value])), NODIE_ROOM: el('room').value, ASSISTANT_NAME: el('assistantName').value, UNMUTE_BACKEND_URL: el('unmuteBackendUrl').value, VOICE_MODEL: el('voiceModel').value, GLOBAL_HOTKEY: el('globalHotkey').value }); window.close(); }
    catch (err) { error(err); }
    finally { el('save').disabled = false; }
};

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

/*
 * Microphone: Automatic or one of the microphones. Their names need the microphone permission, so when
 * none is named yet the default microphone is opened once, only here with Settings open, and closed at once.
 */
const microphone = { devices: [], asked: false, loaded: false, sofa: false };
// Under Sofa Launcher (main.js's launch mode, the same presentation the TV layout uses) Sofa provides the echo-cancelled microphone.
// The microphone actually capturing (reported by the avatar window through main): undefined when unknown.
api.microphoneInUse?.().then(value => { microphone.inUse = value ?? null; if (microphone.loaded) showMicrophones(); }).catch(() => {});
api.onMicrophoneInUse?.(value => { microphone.inUse = value ?? null; if (microphone.loaded) showMicrophones(); });
api.settingsPresentation?.().then(presentation => { microphone.sofa = Boolean(presentation?.sofa); if (microphone.loaded) showMicrophones(); }).catch(() => {});
async function loadMicrophones(current) {
    const media = navigator.mediaDevices, mic = window.NodieMicrophone;
    if (!media?.enumerateDevices || !mic) return;
    let devices = await mic.list(media);
    if (devices.length && !devices.some(device => device.label) && !microphone.asked && !document.hidden) {
        microphone.asked = true;
        let stream;
        try { stream = await media.getUserMedia({ audio: true, video: false }); devices = await mic.list(media); }
        catch { /* Not allowed now: the picker says names appear later. */ }
        finally { stream?.getTracks().forEach(track => track.stop()); }
    }
    microphone.devices = devices; microphone.loaded = true;
    showMicrophones(current);
}
function showMicrophones(current = el('microphoneDevice').value) {
    const select = el('microphoneDevice'), view = window.NodieMicrophone.describe(microphone.devices, current, { sofa: microphone.sofa, inUse: microphone.inUse });
    select.replaceChildren(...view.options.map(option => make('option', { value: option.value, textContent: option.text })));
    select.value = view.value;
    el('microphone-status').textContent = view.status;
    // Highlighted only when the chosen microphone has gone and the default stands in.
    el('microphone-status').classList.toggle('note', view.missing);
}
el('microphoneDevice').addEventListener('change', () => { if (microphone.loaded) showMicrophones(); });
navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (microphone.loaded) loadMicrophones(el('microphoneDevice').value).catch(() => {}); });
// Settings may load before its window is shown: the names are asked for once it is on screen.
document.addEventListener('visibilitychange', () => { if (!document.hidden && microphone.loaded && !microphone.asked) loadMicrophones(el('microphoneDevice').value).catch(() => {}); });

/*
 * People: one list of everyone Nodie knows. A person is a face and a voice matched together
 * (the person links); a face or voice not matched to anyone yet has its own row with "This is…".
 * Choosing a row offers what can be done with that person.
 */
let peopleData = null, refocus = null;
async function loadPeople() {
    const [faces, voices, links] = await Promise.all([api.faceStatus(), api.speakerStatus(), api.personOptions()]);
    publish('faces', faces); publish('speakers', voices);
    // On only when both are: a press while one is off turns both on (the split switches are below).
    const on = faces.enabled && voices.enabled;
    el('people-enabled').checked = on;
    el('face-enabled').checked = faces.enabled; el('speaker-enabled').checked = voices.enabled;
    el('people-status').textContent = copy.peopleStatus({ faces, voices });
    el('face-status').textContent = faces.enabled ? 'On. Faces are recognised while the camera is on.' : 'Off.';
    el('speaker-status').textContent = voices.enabled ? 'On.' : 'Off.';
    el('people-forget').hidden = !faces.profiles.length && !voices.profiles.length;
    el('people-note').textContent = links.memoryAvailable ? '' : "Nodie's long-term memory is offline, so memories can't be counted or linked just now.";
    // Counts only; memory offline or not set up shows nothing beside anyone, never "0".
    let counts = {};
    try { const result = await api.memoryPersonCounts(); if (result?.status === 'connected') counts = result.counts || {}; } catch { /* nothing shown */ }
    const rows = copy.peopleRows({ people: links.people, faces: faces.profiles, voices: voices.profiles, counts });
    peopleData = { faces, voices, links, rows };
    publish('people', { enabled: faces.enabled || voices.enabled, only: on ? null : faces.enabled ? 'faces' : voices.enabled ? 'voices' : null, count: rows.filter(row => row.type === 'person' || row.name).length });
    if (!fresh('people', rows)) return;
    renderPeopleRows(rows);
}
// Something not learned yet is not an error: a neutral "No face yet", not a red cross.
const tick = (label, yes) => make('span', { className: `person-has ${yes ? 'yes' : 'no'}`, textContent: yes ? `${label} ✓` : `No ${label.toLowerCase()} yet` });
function renderPeopleRows(rows) {
    const list = el('people-rows');
    list.replaceChildren();
    if (!rows.length) { list.append(make('p', { textContent: 'Nobody yet. Choose "Set up face and voice" to start with yourself.' })); return; }
    for (const row of rows) {
        const memories = copy.memoryCount(row);
        const details = make('span', { className: 'person-details' }, tick('Face', row.face), tick('Voice', row.voice));
        if (row.type !== 'person') details.append(make('span', { className: 'person-unmatched', textContent: 'Not matched yet' }));
        if (memories) details.append(make('span', { className: 'person-memories', textContent: memories }));
        const button = make('button', { type: 'button', className: `person-row${row.type === 'person' ? '' : ' unmatched'}` }, make('span', { className: 'person-name', textContent: row.name || 'Someone new' }), details);
        button.setAttribute('aria-label', copy.personSummary(row));
        button.dataset.id = row.id;
        button.onclick = () => personMenu(row, button);
        list.append(button);
    }
    const target = refocus && [...list.querySelectorAll('.person-row')].find(node => node.dataset.id === refocus);
    refocus = null;
    target?.focus();
}
/** Run a change, reload the list and put the remote back on the row (when it still exists). */
const peopleChange = (id, work, done) => { refocus = id; return work().then(loadPeople).then(() => done && ui.toast(done)).catch(err => { refocus = null; error(err); }); };
const tvLayout = () => document.documentElement.classList.contains('tv');
function personMenu(row, button) {
    const name = row.name || 'Someone new';
    const actions = row.type === 'person' ? personActions(row, button) : profileActions(row, button);
    return ui.choose({ title: name, message: copy.capital(copy.personSummary(row).replace(/^[^:]*: /, '')), options: actions.map(([label]) => label) }).then(i => { if (i >= 0) actions[i][1](); });
}
function personActions(row, button) {
    const { links } = peopleData;
    const unmatched = kind => peopleData.rows.filter(other => other.type === kind);
    const actions = [];
    // The guide asks for the name: the same name joins this person.
    if (!row.face) actions.push(['Add their face', () => api.openEnrolment('face').catch(error)]);
    if (!row.voice) actions.push(['Add their voice', () => api.openEnrolment('voice').catch(error)]);
    for (const kind of ['face', 'voice']) if (!row[kind] && unmatched(kind).length) actions.push([`Choose their ${kind}…`, () => matchProfile(row, kind)]);
    actions.push(['Rename', () => rename(button, row.name, value => peopleChange(row.id, () => api.renamePerson(row.id, value), 'Renamed'))]);
    // Memory names stay off the TV: it is a shared screen.
    if (row.memory && !tvLayout()) actions.push(['See what Nodie remembers', () => showMemories(row)]);
    // Choosing a memory lists memory names: desktop only (the TV gets none from main.js either).
    if (!tvLayout() && links.memoryAvailable && links.memories.length) actions.push([row.memory ? 'Change linked memories' : 'Link to memories', () => linkMemory(row)]);
    if (row.face && row.voice) actions.push(['Separate face and voice', async () => {
        if (await ui.confirm(`Separate ${row.name}'s face and voice? Nodie keeps both, but treats them as two people.`, 'Separate', 'Keep together')) peopleChange(null, () => api.removePerson(row.id), 'Separated');
    }]);
    actions.push(['Forget this person', async () => {
        if (await ui.confirm(`Forget ${row.name}? Nodie forgets their face and voice. She still remembers what you've talked about.`, 'Forget', 'Keep')) peopleChange(null, () => api.forgetPerson(row.id), 'Forgotten');
    }]);
    return actions;
}
/** A face or voice not matched to anyone yet. */
function profileActions(row, button) {
    const kind = row.type, other = kind === 'face' ? 'voice' : 'face';
    const edit = (id, name) => kind === 'face' ? api.faceEdit(id, name) : api.speakerEdit(id, name);
    // Who it could be: people without a face (or voice) yet, or someone's unmatched voice (or face).
    const candidates = [
        ...peopleData.rows.filter(person => person.type === 'person' && !person[kind]),
        ...peopleData.rows.filter(person => person.type === other && person.name)
    ];
    const actions = [];
    if (candidates.length) actions.push(['This is…', async () => {
        const i = await ui.choose({ title: `This ${kind} is…`, options: candidates.map(person => person.type === 'person' ? person.name : `${person.name} (${other} only)`) });
        if (i < 0) return;
        const target = candidates[i];
        if (!await ui.confirm(`Is this ${kind} ${target.name}'s? Nodie will treat them as one person.`, 'Yes, match', 'Cancel')) return;
        peopleChange(target.id, async () => {
            if (row.name !== target.name) await edit(row.id, target.name);
            const faceId = kind === 'face' ? row.id : target.type === 'face' ? target.id : null;
            const voiceId = kind === 'voice' ? row.id : target.type === 'voice' ? target.id : null;
            await api.savePerson({ id: target.type === 'person' ? target.id : null, name: target.name, faceId, voiceId, memoryId: target.memory ? target.memory.id : null });
        }, 'Matched');
    }]);
    actions.push([row.name ? 'Rename' : 'Name', () => rename(button, row.name || '', value => peopleChange(row.id, () => edit(row.id, value), 'Saved'))]);
    // Joining two unmatched faces (or voices) that are the same person.
    const same = peopleData.rows.filter(p => p.type === kind && p.id !== row.id);
    if (same.length) actions.push([`Same ${kind} as…`, async () => {
        const i = await ui.choose({ title: `${row.name || 'This'} is the same ${kind} as…`, options: same.map(p => copy.personLine(p, kind === 'face' ? 'seen' : 'heard')) });
        if (i < 0) return;
        const keep = same[i];
        if (await ui.confirm(`Join them? The name "${copy.personName(keep)}" is kept. This can't be undone.`, 'Join', 'Keep separate')) peopleChange(keep.id, () => kind === 'face' ? api.faceMerge(row.id, keep.id) : api.speakerMerge(row.id, keep.id));
    }]);
    actions.push([`Forget this ${kind}`, async () => { if (await ui.confirm(`Forget this ${kind}?`, 'Forget', 'Keep')) peopleChange(null, () => edit(row.id, null), 'Forgotten'); }]);
    return actions;
}
/** A person without a face (or voice) yet: choose one Nodie has learned but not matched. */
async function matchProfile(person, kind) {
    const options = peopleData.rows.filter(row => row.type === kind);
    const i = await ui.choose({ title: `${person.name}'s ${kind} is…`, options: options.map(row => copy.personLine(row, kind === 'face' ? 'seen' : 'heard')) });
    if (i < 0) return;
    const profile = options[i];
    peopleChange(person.id, async () => {
        if (profile.name !== person.name) await (kind === 'face' ? api.faceEdit(profile.id, person.name) : api.speakerEdit(profile.id, person.name));
        await api.savePerson({ id: person.id, name: person.name, faceId: kind === 'face' ? profile.id : null, voiceId: kind === 'voice' ? profile.id : null, memoryId: person.memory ? person.memory.id : null });
    }, 'Matched');
}
async function linkMemory(person) {
    const memories = peopleData.links.memories;
    const options = [...memories.map(memory => memory.name), ...(person.memory ? ['No memories'] : [])];
    const i = await ui.choose({ title: `Which memories are ${person.name}'s?`, options });
    if (i < 0) return;
    const memory = memories[i] || null;
    // savePerson needs one of their profiles; either already belongs to this person.
    peopleChange(person.id, () => api.savePerson({ id: person.id, name: person.name, faceId: person.faceIds[0] || null, voiceId: person.voiceIds[0] || null, memoryId: memory ? memory.id : null }), 'Saved');
}
/** Desktop only: open Memory and look up the memory this person is linked to. */
function showMemories(person) {
    el('sec-memory').scrollIntoView({ block: 'start' });
    memoryExplorer.reset();
    memoryExplorer.openEntity(person.memory.id, person.memory.name);
}

el('people-split').onclick = () => {
    const box = el('people-split-box'), open = box.hidden;
    box.hidden = !open; el('people-split').setAttribute('aria-expanded', String(open));
    if (open) el('face-enabled').focus();
};
/** One switch for both: on turns faces and voices on, off turns both off. */
el('people-enabled').onchange = async () => {
    const input = el('people-enabled'), on = input.checked;
    input.disabled = true;
    try { await Promise.all([api.faceEnabled(on), api.speakerEnabled(on)]); await loadPeople(); ui.toast(on ? 'Recognising people' : 'Not recognising anyone'); }
    catch (err) { error(err); await loadPeople().catch(() => { el('people-status').textContent = "Nodie can't tell whether this is on right now."; }); }
    finally { input.disabled = false; }
};
el('face-enabled').onchange = switchHandler('face-enabled', 'face-status', on => api.faceEnabled(on), loadPeople);
el('speaker-enabled').onchange = switchHandler('speaker-enabled', 'speaker-status', on => api.speakerEnabled(on), loadPeople);
// Guided enrolment runs in the avatar window; Settings closes and the guide takes the screen.
el('enrol-person').onclick = () => api.openEnrolment('both').catch(error);
el('people-forget').onclick = async () => {
    if (await ui.confirm("Forget everyone? Nodie forgets every face and voice and stops recognising people. She still remembers what you've talked about.", 'Forget everyone', 'Keep')) {
        Promise.all([api.faceForget(), api.speakerForget()]).then(loadPeople).then(() => ui.toast('Forgotten')).catch(error);
    }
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

/* There are no Refresh buttons: a section reloads when it is opened (TV) or the window regains focus (desktop). */
const RELOAD = { 'sec-people': [loadPeople], 'sec-privacy': [loadJournal], 'sec-log': [loadJournal], 'sec-questions': [loadJournal], 'sec-health': [loadDiagnostics], 'sec-connections': [loadConnections], 'sec-memory': [() => loadMemory(true)] };
document.addEventListener('nodie-section-open', event => { for (const reload of RELOAD[event.detail] || []) reload().catch(error); });
window.addEventListener('focus', () => {
    if (document.documentElement.classList.contains('tv')) return;
    for (const reload of [loadPeople, loadJournal, loadDiagnostics, loadMemory, loadConnections]) reload().catch(() => {});
});

load().catch(error);
loadPeople().catch(error);
loadJournal().catch(error);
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
        // Each item already says "link" ("1 link: works at"), so this line has no title.
        if (data.relationshipTypes.length) lines.push([null, data.relationshipTypes.map(r => r.text).join(' · ')]);
        el('memory-breakdown').replaceChildren(...lines.map(([title, text]) => title ? make('p', {}, make('b', { textContent: `${title}: ` }), text) : make('p', { textContent: text })));
        renderMemoryKinds(connected && data.total ? data.labels : []);
        const recent = namesShown() ? data.recent : [];
        el('memory-recent-title').hidden = !recent.length;
        el('memory-recent').replaceChildren(...recent.map(m => memoryItem(m.name, [m.label, m.ago].filter(Boolean).join(' · '))));
    } catch {
        publish('memory', null);
        status.dataset.state = 'off'; status.firstChild.textContent = "Nodie can't check her memory right now."; version.hidden = true;
        el('memory-reason').hidden = true; el('memory-search-box').hidden = true;
        el('memory-stats').replaceChildren(); el('memory-breakdown').replaceChildren(); el('memory-recent').replaceChildren(); el('memory-recent-title').hidden = true;
        renderMemoryKinds([]);
    }
}
async function searchMemory() {
    const query = el('memory-search').value.trim();
    if (!query) { el('memory-search-status').textContent = ''; el('memory-results').replaceChildren(); return; }
    el('memory-search-status').textContent = 'Looking…';
    try {
        const result = await api.memorySearch(query);
        el('memory-search-status').textContent = result.status !== 'ok' ? result.reason || "Nodie can't search her memory right now." : result.matches.length ? `${copy.capital(copy.plural(result.matches.length, 'match', 'matches'))}.` : 'Nothing found.';
        // A match opens in the explorer (desktop only: the TV gets no search).
        el('memory-results').replaceChildren(...result.matches.map(m => {
            if (!Number.isSafeInteger(m.id)) return memoryItem(m.name, m.label);
            const open = make('button', { type: 'button', className: 'memory-link', textContent: m.name });
            open.onclick = () => openMemory(m.id, m.name);
            return make('li', {}, open, m.label ? make('span', { className: 'memory-detail', textContent: m.label }) : '');
        }));
    } catch { el('memory-search-status').textContent = "Nodie can't search her memory right now."; el('memory-results').replaceChildren(); }
}
el('memory-search-go').onclick = () => searchMemory();
el('memory-search').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); searchMemory(); } });
loadMemory().catch(() => {});

/*
 * Browse memory (modules/memory-explorer.js): each kind opens its memories, a memory opens its page,
 * and its links open in turn. Read-only. The TV is a shared screen: names appear there only after
 * the owner chooses to show them, and main.js hides them again when Settings closes.
 */
const explorerUi = window.NodieMemoryExplorer;
let memoryNamesAsked = false;
function drawExplorer(focus = true) {
    const exploring = memoryExplorer.depth > 0;
    el('sec-memory').classList.toggle('memory-exploring', exploring);
    explorerUi.render(el('memory-explorer'), memoryExplorer, { tv: tvLayout(), focus });
    // Back at Memory: the kind that was opened takes focus again.
    if (!exploring && focus) {
        const kind = memoryExplorer.view.focus;
        (el('memory-kinds').querySelector(`[data-key="${CSS.escape(kind || '')}"]`) || el('memory-kinds').querySelector('button'))?.focus();
    }
}
const memoryExplorer = explorerUi.createController({ api, onChange: (_view, { focus }) => drawExplorer(focus) });
/** On the TV, ask once (per Settings window) before memory names go on the shared screen. */
async function memoryNamesAllowed() {
    if (!tvLayout() || memoryNamesAsked) return true;
    if (!await ui.confirm("Show memory names on the TV? Anyone in the room will see them. They're hidden again when you close Settings.", 'Show names', 'Keep hidden')) return false;
    try { await api.memoryNamesOnTv(); } catch (err) { error(err); return false; }
    memoryNamesAsked = true;
    return true;
}
async function openKind(kind) {
    memoryExplorer.view.focus = `k:${kind.label}`;
    if (!await memoryNamesAllowed()) return;
    memoryExplorer.openKind(kind.label, copy.capital(kind.text.replace(/^\d+ /, '')));
}
async function openMemory(id, name) {
    if (!await memoryNamesAllowed()) return;
    memoryExplorer.reset();
    memoryExplorer.openEntity(id, name);
}
/** "22 people", "5 places"…: one row per kind of memory, each opening the explorer. */
function renderMemoryKinds(labels) {
    el('memory-browse').hidden = !labels.length;
    // Redrawn only when the counts change, so a refresh doesn't take focus from the remote.
    if (!fresh('memory-kinds', labels)) return;
    el('memory-kinds').replaceChildren(...labels.map(kind => {
        const button = make('button', { type: 'button', className: 'memory-row' }, make('span', { className: 'memory-row-name', textContent: copy.capital(kind.text) }));
        button.dataset.key = `k:${kind.label}`;
        button.onclick = () => openKind(kind);
        return make('li', {}, button);
    }));
}
// The remote's Back (modules/settings-tv.js) goes up one level in the explorer before leaving Memory.
ui.paneBack = () => {
    if (memoryExplorer.depth === 0 || !el('sec-memory').contains(document.activeElement)) return false;
    return memoryExplorer.back();
};
// Desktop: Escape or Alt+Left goes back a level (the TV layout routes its keys before this).
el('sec-memory').addEventListener('keydown', event => {
    if (memoryExplorer.depth === 0 || !explorerUi.isBackKey(event) || event.target.matches?.('input, textarea, select')) return;
    event.preventDefault();
    memoryExplorer.back();
});
// Reopening Memory on the TV starts again at the top.
document.addEventListener('nodie-section-open', event => { if (event.detail === 'sec-memory' && memoryExplorer.depth) { memoryExplorer.reset(); drawExplorer(false); } });
