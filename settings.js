const api = window.nodie;
const el = id => document.getElementById(id);
let currentPlan;
const error = err => { el('settings-error').textContent = err.message || String(err); el('settings-error').scrollIntoView({ block: 'center' }); };
async function load() {
    const config = await api.getConfig();
    el('announcementsEnabled').checked = config.ANNOUNCEMENTS_ENABLED;
    el('curiosityLevel').value = config.CURIOSITY_LEVEL;
    el('avatarEnabled').checked = config.AVATAR_ENABLED;
    el('avatarIdleEnabled').checked = config.AVATAR_IDLE_ENABLED;
    for (const [id, key] of Object.entries({ assistantName: 'ASSISTANT_NAME', unmuteBackendUrl: 'UNMUTE_BACKEND_URL', voiceModel: 'VOICE_MODEL', globalHotkey: 'GLOBAL_HOTKEY' })) el(id).value = config[key] || '';
    if (!config.AVATAR_ENABLED) el('avatarStatus').textContent = 'Hidden';
    else if (config.VOICE_MODE === 'local') {
        try { const health = await api.voiceHealth(); el('avatarStatus').textContent = health.avatar?.lipSyncConfigured ? 'Neural lip sync configured' : 'Static portrait'; }
        catch { el('avatarStatus').textContent = 'Status unavailable'; }
    } else el('avatarStatus').textContent = config.MUSETALK_WS ? 'Realtime avatar configured' : 'Static portrait';
    render(await api.getSecurityStatus());
    await loadDiagnostics();
    await loadSpeakers();
}
function render(status) {
    el('scan-status').textContent = `Status: ${status.state}. Last scan: ${status.checkedAt || 'not yet checked'}. ${status.error || ''}`;
    el('scan').disabled = status.state === 'scanning';
    el('updates').replaceChildren();
    for (const item of status.containers || []) {
        const row = document.createElement('div');
        const title = document.createElement('h3'); title.textContent = `${item.name}: ${item.status}`;
        const info = document.createElement('p'); info.textContent = `${item.image} — ${item.reason}`;
        row.append(title, info);
        if (['update-recommended', 'security-review'].includes(item.status)) {
            const button = document.createElement('button'); button.textContent = 'Review update';
            button.onclick = async () => { try { currentPlan = await api.reviewUpdate(item.id); el('update-plan').textContent = currentPlan.summary; el('apply').hidden = false; el('apply').textContent = currentPlan.executable ? 'Confirm and apply…' : 'Open official update instructions'; } catch (err) { error(err); } };
            const dismiss = document.createElement('button'); dismiss.textContent = 'Dismiss notification'; dismiss.onclick = () => api.dismissUpdate(item.recommendationId).catch(error);
            row.append(button, dismiss);
        }
        el('updates').append(row);
    }
}
async function loadDiagnostics() {
    const status = await api.getDiagnostics();
    el('diagnostics-status').textContent = JSON.stringify(status, null, 2);
}
el('diagnostics-refresh').onclick = () => loadDiagnostics().catch(error);
el('scan').onclick = () => api.scanSecurity().then(render).catch(error);
el('apply').onclick = async () => {
    if (!currentPlan) return;
    el('apply').disabled = true;
    try { const result = await api.applyUpdate(currentPlan.id); el('update-plan').textContent = result.message || result.status; }
    catch (err) { error(err); }
    finally { el('apply').hidden = true; el('apply').disabled = false; currentPlan = null; }
};
el('clear-history').onclick = () => api.clearHistory().then(() => { el('history-status').textContent = 'Saved conversation history cleared.'; }).catch(error);
el('cancel').onclick = () => window.close();
el('save').onclick = async () => {
    el('settings-error').textContent = '';
    el('save').disabled = true;
    try { await api.saveSettings({ ANNOUNCEMENTS_ENABLED: el('announcementsEnabled').checked, CURIOSITY_LEVEL: el('curiosityLevel').value, AVATAR_ENABLED: el('avatarEnabled').checked, AVATAR_IDLE_ENABLED: el('avatarIdleEnabled').checked, ASSISTANT_NAME: el('assistantName').value, UNMUTE_BACKEND_URL: el('unmuteBackendUrl').value, VOICE_MODEL: el('voiceModel').value, GLOBAL_HOTKEY: el('globalHotkey').value }); window.close(); }
    catch (err) { error(err); }
    finally { el('save').disabled = false; }
};
api.onSecurityStatus(render);
load().catch(error);

async function loadSpeakers() {
    const status = await api.speakerStatus();
    el('speaker-enabled').checked = status.enabled;
    el('speaker-status').textContent = status.enabled ? 'Enabled. Unmute learns recurring voice profiles from bounded audio windows. Introduce yourself and confirm the proposed name; uncertain/overlapping words stay unattributed.' : 'Disabled. No new voice profiles are collected.';
    el('speaker-profiles').replaceChildren();
    if (!status.profiles.length) el('speaker-profiles').textContent = 'No voice profiles learned yet.';
    const label = profile => `${profile.name || 'Unfamiliar speaker'} (${profile.id.slice(0, 8)})`;
    for (const profile of status.profiles) {
        const row = document.createElement('div');
        const name = document.createElement('input'); name.value = profile.name || ''; name.placeholder = 'Unfamiliar speaker'; name.maxLength = 80; name.setAttribute('aria-label', 'Speaker name');
        const rename = document.createElement('button'); rename.textContent = 'Save name'; rename.onclick = () => api.speakerEdit(profile.id, name.value).then(loadSpeakers).catch(error);
        const details = document.createElement('p'); details.textContent = `${label(profile)} · ${profile.voiceSamples || 1} voice sample(s) · Last heard ${new Date(profile.lastSeen).toLocaleString()}`;
        const forget = document.createElement('button'); forget.textContent = 'Remove voice profile'; forget.onclick = async () => {
            if (!window.confirm(`Remove the voice profile for ${label(profile)}? Reverie memories will remain.`)) return;
            forget.disabled = true;
            try { await api.speakerEdit(profile.id, null); await loadSpeakers(); } catch (err) { error(err); } finally { forget.disabled = false; }
        };
        row.append(details, name, rename, forget);
        if (status.profiles.length > 1) {
            const target = document.createElement('select'); target.setAttribute('aria-label', `Merge ${label(profile)} into`);
            const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = 'Choose person to keep'; target.append(placeholder);
            for (const other of status.profiles.filter(p => p.id !== profile.id)) {
                const option = document.createElement('option'); option.value = other.id; option.textContent = label(other); target.append(option);
            }
            const merge = document.createElement('button'); merge.textContent = 'Merge duplicate'; merge.disabled = true;
            target.onchange = () => { merge.disabled = !target.value; };
            merge.onclick = async () => {
                const other = status.profiles.find(p => p.id === target.value);
                if (!other || !window.confirm(`Merge ${label(profile)} into ${label(other)}? Keep the destination name and both sets of voice samples. This cannot be undone.`)) return;
                merge.disabled = true;
                try { await api.speakerMerge(profile.id, other.id); await loadSpeakers(); } catch (err) { error(err); } finally { merge.disabled = !target.value; }
            };
            row.append(target, merge);
        }
        el('speaker-profiles').append(row);
    }
}
el('speaker-enabled').onchange = async () => {
    const input=el('speaker-enabled'), previous=!input.checked;input.disabled=true;
    try {await api.speakerEnabled(input.checked);await loadSpeakers();}
    catch(err) {input.checked=previous;error(err);try {await loadSpeakers();}catch {el('speaker-status').textContent='Recognition status could not be confirmed.';}}
    finally {input.disabled=false;}
};
el('speaker-forget').onclick = () => { if (window.confirm('Remove all voice profiles and disable recognition? Reverie memories will remain.')) api.speakerForget().then(loadSpeakers).catch(error); };

async function loadFaces() {
    const status = await api.faceStatus();
    el('face-enabled').checked = status.enabled;
    el('face-status').textContent = status.enabled ? 'Matching selected camera frames; unknown candidates stay in memory until a label is confirmed. Recent matches reach Unmute as uncertain observations. Introduce one visible person, then confirm the label on screen.' : 'Disabled. No faces are collected.';
    el('face-profiles').replaceChildren();
    if (!status.profiles.length) el('face-profiles').textContent = 'No face profiles learned yet.';
    for (const profile of status.profiles) {
        const row = document.createElement('div');
        const label = document.createElement('p'); label.textContent = `${profile.name || 'Unfamiliar face'} (${profile.id.slice(0, 8)}) — last seen ${new Date(profile.lastSeen).toLocaleString()}`;
        const input = document.createElement('input'); input.type = 'text'; input.value = profile.name || ''; input.maxLength = 80; input.setAttribute('aria-label', 'Face profile name');
        const save = document.createElement('button'); save.textContent = 'Save name'; save.onclick = () => api.faceEdit(profile.id, input.value).then(loadFaces).catch(error);
        const remove = document.createElement('button'); remove.textContent = 'Forget'; remove.onclick = () => { if (confirm('Forget this face profile?')) api.faceEdit(profile.id, null).then(loadFaces).catch(error); };
        const targets = document.createElement('select'); targets.setAttribute('aria-label', 'Merge face into');
        const placeholder = document.createElement('option'); placeholder.value = ''; placeholder.textContent = 'Merge into…'; targets.append(placeholder);
        for (const other of status.profiles.filter(p => p.id !== profile.id)) { const option = document.createElement('option'); option.value = other.id; option.textContent = `${other.name || 'Unfamiliar face'} (${other.id.slice(0, 8)})`; targets.append(option); }
        const merge = document.createElement('button'); merge.textContent = 'Merge'; merge.disabled = true; targets.onchange = () => { merge.disabled = !targets.value; };
        merge.onclick = () => { if (confirm('Merge these face profiles, retaining the target name?')) api.faceMerge(profile.id, targets.value).then(loadFaces).catch(error); };
        row.append(label, input, save, remove, targets, merge); el('face-profiles').append(row);
    }
}
el('face-enabled').onchange = async () => {
    const input=el('face-enabled'), previous=!input.checked;input.disabled=true;
    try {await api.faceEnabled(input.checked);await loadFaces();}
    catch(err) {input.checked=previous;error(err);try {await loadFaces();}catch {el('face-status').textContent='Recognition status could not be confirmed.';}}
    finally {input.disabled=false;}
};
el('face-refresh').onclick = () => loadFaces().catch(error);
el('face-forget').onclick = () => { if (confirm('Delete every face profile and disable recognition?')) api.faceForget().then(loadFaces).catch(error); };
loadFaces().catch(error);

async function loadJournal(){
 const data=await api.listJournal();el('journal-retention').value=String(data.retentionDays);el('journal-enabled').checked=data.enabled;
 el('journal-status').textContent=`${data.events.length} retained events. Showing the latest 100.`;
 const labels={appeared:'appeared in view','out-of-view':'no longer in view',observed:'observed',recognised:'possible recognition','name-confirmed':'name confirmed'};
 el('journal-events').replaceChildren(...data.events.slice(-100).reverse().map(event=>{const li=document.createElement('li');li.textContent=`${new Date(event.at).toLocaleString()} · ${event.source} · ${event.subject}: ${labels[event.kind]}${event.uncertain?' (uncertain)':''}`;return li;}));
}
el('journal-refresh').onclick=()=>loadJournal().catch(error);
el('journal-clear').onclick=()=>{if(confirm('Permanently clear all saved events?'))api.clearJournal().then(loadJournal).catch(error);};
el('journal-enabled').onchange=()=>api.journalEnabled(el('journal-enabled').checked).then(loadJournal).catch(error);
el('journal-retention').onchange=()=>api.journalRetention(Number(el('journal-retention').value)).then(loadJournal).catch(error);
loadJournal().catch(error);


let personChoices;
async function loadPeople(){
 const data=await api.personOptions();personChoices=data;
 const select=(id,rows,empty)=>{const input=el(id);input.replaceChildren();const none=document.createElement('option');none.value='';none.textContent=empty;input.append(none);for(const row of rows){const option=document.createElement('option');option.value=String(row.id);option.textContent=row.name+' ('+String(row.id).slice(0,8)+')';input.append(option);}};
 select('person-existing',data.people,'Create a new local person');select('person-face',data.faces,'No face selected');select('person-voice',data.voices,'No voice selected');select('person-memory',[...new Map([...data.memories,...data.people.map(p=>p.memory).filter(Boolean)].map(m=>[m.id,m])).values()],'No memory link');
 el('people-status').textContent=data.memoryAvailable?'Select the profiles you know belong to this person.':'Memory is unavailable; recognition profiles can still be linked locally.';
 el('people-list').replaceChildren(...data.people.map(p=>{const row=document.createElement('p');row.textContent=p.name+': '+p.faces.length+' face profile(s), '+p.voices.length+' voice profile(s)'+(p.memory?', memory: '+p.memory.name:'');const button=document.createElement('button');button.textContent='Unlink';button.onclick=()=>api.removePerson(p.id).then(loadPeople).catch(error);row.append(button);return row;}));
}
el('person-existing').onchange=()=>{const p=personChoices?.people.find(p=>p.id===el('person-existing').value);el('person-name').value=p?.name||'';el('person-memory').value=p?.memory?String(p.memory.id):'';};
el('people-refresh').onclick=()=>loadPeople().catch(error);
el('person-save').onclick=async()=>{const button=el('person-save');button.disabled=true;try{await api.savePerson({id:el('person-existing').value||null,name:el('person-name').value,faceId:el('person-face').value||null,voiceId:el('person-voice').value||null,memoryId:el('person-memory').value===''?null:Number(el('person-memory').value)});await loadPeople();}catch(e){error(e);}finally{button.disabled=false;}};
loadPeople().catch(error);

// Memory (read-only Reverie overview): counts, latest names, names-only search.
const memoryItem = (text, detail) => { const li = document.createElement('li'); li.append(text); if (detail) { const small = document.createElement('span'); small.className = 'memory-detail'; small.textContent = detail; li.append(small); } return li; };
function memoryStat(value, label) {
    const tile = document.createElement('div'); tile.className = 'memory-stat';
    const number = document.createElement('strong'); number.textContent = value.toLocaleString();
    const caption = document.createElement('span'); caption.textContent = label;
    tile.append(number, caption);
    return tile;
}
async function loadMemory(refresh = false) {
    const button = el('memory-refresh'); button.disabled = true;
    el('memory-status').dataset.state = 'checking'; el('memory-status').textContent = 'Checking memory…';
    try {
        const data = await api.memoryOverview(refresh);
        const connected = data.status === 'connected';
        el('memory-status').dataset.state = connected ? 'ok' : 'off';
        el('memory-status').textContent = connected ? `Reverie connected${data.version ? ` · v${data.version}` : ''}` : 'Reverie not connected';
        el('memory-reason').textContent = connected ? '' : data.reason || ''; el('memory-reason').hidden = connected || !data.reason;
        el('memory-search-box').hidden = !connected;
        // Big numbers first: total, the three largest kinds, then links between memories.
        const tiles = connected ? [memoryStat(data.total, data.total === 1 ? 'memory' : 'memories'), ...data.labels.slice(0, 3).map(l => memoryStat(l.count, l.text.replace(/^\d+ /, '')))] : [];
        if (connected && data.total && data.relationships !== null) tiles.push(memoryStat(data.relationships, data.relationships === 1 ? 'link' : 'links'));
        el('memory-stats').replaceChildren(...tiles);
        const lines = [];
        if (data.labels.length > 3) lines.push(['By kind', data.labels.map(l => l.text).join(' · ')]);
        if (data.relationshipTypes.length) lines.push(['Links', data.relationshipTypes.map(r => r.text).join(' · ')]);
        el('memory-breakdown').replaceChildren(...lines.map(([title, text]) => { const p = document.createElement('p'); const b = document.createElement('b'); b.textContent = `${title}: `; p.append(b, text); return p; }));
        el('memory-recent-title').hidden = !data.recent.length;
        el('memory-recent').replaceChildren(...data.recent.map(m => memoryItem(m.name, [m.label, m.ago].filter(Boolean).join(' · '))));
        if (connected && !data.total) el('memory-breakdown').replaceChildren(Object.assign(document.createElement('p'), { textContent: 'No memories saved yet.' }));
    } catch {
        el('memory-status').dataset.state = 'off'; el('memory-status').textContent = 'Memory status is unavailable right now.'; el('memory-reason').hidden = true; el('memory-search-box').hidden = true;
        el('memory-stats').replaceChildren(); el('memory-breakdown').replaceChildren(); el('memory-recent').replaceChildren(); el('memory-recent-title').hidden = true;
    } finally { button.disabled = false; }
}
async function searchMemory() {
    const query = el('memory-search').value.trim();
    if (!query) { el('memory-search-status').textContent = ''; el('memory-results').replaceChildren(); return; }
    el('memory-search-status').textContent = 'Searching…';
    try {
        const result = await api.memorySearch(query);
        el('memory-search-status').textContent = result.status !== 'ok' ? result.reason || 'Memory search is unavailable.' : result.matches.length ? `Top ${result.matches.length} match${result.matches.length === 1 ? '' : 'es'}` : 'No matching memories.';
        el('memory-results').replaceChildren(...result.matches.map(m => memoryItem(m.name, m.label)));
        // On the TV the results list holds no focus, so bring it on screen.
        (result.matches.length ? el('memory-results') : el('memory-search-status')).scrollIntoView({ block: 'nearest' });
    } catch { el('memory-search-status').textContent = 'Memory search is unavailable right now.'; el('memory-results').replaceChildren(); }
}
el('memory-refresh').onclick = () => loadMemory(true);
el('memory-search-go').onclick = () => searchMemory();
el('memory-search').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); searchMemory(); } });
loadMemory();
