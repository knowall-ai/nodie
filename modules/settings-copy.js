/**
 * Plain-English wording for the settings screen (desktop and TV): dates, plurals, the one-line
 * status of each section, and summaries of updates and system health.
 * Pure functions, so they can be unit-tested without a DOM.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.NodieSettingsCopy = api;
})(typeof window !== 'undefined' ? window : globalThis, () => {
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const pad = n => String(n).padStart(2, '0');
    const capital = text => text.charAt(0).toUpperCase() + text.slice(1);
    const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

    /** "just now", "today at 17:00", "yesterday at 09:05", "on 3 Dec" (with the year when it differs). */
    function when(value, now = Date.now()) {
        const date = new Date(value);
        if (value === null || value === undefined || value === '' || Number.isNaN(date.getTime())) return 'never';
        const today = new Date(now);
        const midnight = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
        const days = Math.round((midnight(today) - midnight(date)) / 86400000);
        const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
        if (days === 0) return Math.abs(today - date) < 120000 ? 'just now' : `today at ${time}`;
        if (days === 1) return `yesterday at ${time}`;
        return `on ${date.getDate()} ${MONTHS[date.getMonth()]}${date.getFullYear() === today.getFullYear() ? '' : ` ${date.getFullYear()}`}`;
    }

    const CURIOSITY = { off: 'Never', observe: 'Test mode', low: 'Rarely', normal: 'Sometimes', high: 'Often' };
    const RETENTION = { 7: 'a week', 30: 'a month', 0: 'until cleared' };
    const NEEDS_ATTENTION = ['update-recommended', 'security-review'];
    const recognition = info => !info ? '' : !info.enabled ? 'Off' : info.count ? `On · ${plural(info.count, 'person', 'people')}` : 'On';

    /**
     * The value shown beside each row of the section list, keyed by section (`sec-<key>` in
     * settings.html) or group. Missing data gives an empty string, never a guess.
     * @param {{faceOn?:boolean, people?:{enabled:boolean,count:number},
     *   curiosity?:string, journal?:{enabled:boolean,retentionDays:number}, updates?:number, alerts?:number}} data
     */
    function listStatus(data = {}) {
        const updates = data.updates ? `${plural(data.updates, 'update')}` : '';
        const health = data.alerts ? `${plural(data.alerts, 'thing')} to look at` : '';
        return {
            appearance: data.faceOn === undefined ? '' : data.faceOn ? 'Face on' : 'Hidden',
            people: recognition(data.people),
            questions: CURIOSITY[data.curiosity] || '',
            privacy: !data.journal ? '' : data.journal.enabled ? `Log on · ${RETENTION[data.journal.retentionDays] || plural(data.journal.retentionDays, 'day')}` : 'Log off',
            memory: data.memory === undefined ? '' : data.memory === null ? "Can't reach" : `${data.memory.toLocaleString()} ${data.memory === 1 ? 'memory' : 'memories'}`,
            updates, health,
            advanced: updates || health
        };
    }

    /** How many containers in a security status need the owner's attention. */
    const updatesWaiting = status => (status?.containers || []).filter(item => NEEDS_ATTENTION.includes(item.status)).length;

    /** Updates: one sentence, the items to act on, the ones that could not be checked, and how many are fine. */
    function updates(status = {}, now = Date.now()) {
        const items = status.containers || [];
        const attention = items.filter(item => NEEDS_ATTENTION.includes(item.status));
        const unknown = items.filter(item => item.status === 'unknown');
        const current = items.length - attention.length - unknown.length;
        const checked = status.checkedAt ? ` Last checked ${when(status.checkedAt, now)}.` : '';
        let headline;
        if (status.state === 'scanning') headline = 'Checking for updates…';
        else if (status.state === 'unknown') headline = `Nodie couldn't check for updates.${status.error ? ` ${status.error}` : ''}${checked}`;
        else if (!status.checkedAt) headline = 'Not checked yet.';
        else if (attention.length) headline = `${capital(plural(attention.length, 'update'))} to look at.${checked}`;
        else if (unknown.length) headline = `Nothing to install.${checked}`;
        else headline = `Everything is up to date.${checked}`;
        return { headline, attention, unknown, current };
    }
    const UPDATE_LABEL = { 'update-recommended': 'update available', 'security-review': 'needs a security check', unknown: "couldn't be checked" };
    const updateTitle = item => `${item.name} — ${UPDATE_LABEL[item.status] || item.status}`;

    const ALERTS = {
        unhealthy: 'is not responding properly', 'out-of-memory': 'ran out of memory', stopped: 'has stopped',
        'restart-loop': 'keeps restarting', restarted: 'restarted', 'new-container': 'is new'
    };
    /** System health: one sentence, then one short line for each thing to look at. */
    function health(status = {}, now = Date.now()) {
        const alerts = status.alerts || [];
        const items = alerts.map(alert => alert.code === 'resource-pressure' ? 'This computer is running low on memory or is very busy'
            : ALERTS[alert.code] ? `${alert.service} ${ALERTS[alert.code]}` : `${alert.service}: ${alert.message}`);
        const checked = status.checkedAt ? ` Checked ${when(status.checkedAt, now)}.` : '';
        const headline = status.state === 'unavailable' ? `Nodie can't check right now.${checked}`
            : status.state !== 'checked' ? 'Not checked yet.'
                : items.length ? `${capital(plural(items.length, 'thing'))} to look at.${checked}` : `All good.${checked}`;
        const facts = [];
        if (Number.isFinite(status.containers)) facts.push(plural(status.containers, 'service'));
        if (Number.isFinite(status.availableMemoryMB)) facts.push(`${(status.availableMemoryMB / 1024).toFixed(1)} GB memory free`);
        return { headline, items, detail: facts.join(' · ') };
    }

    /** Lip movement in words (Appearance). */
    function avatarStatus({ shown, lipSync, known = true }) {
        if (!shown) return 'Face hidden.';
        if (!known) return "Can't check lip movement right now.";
        return lipSync ? 'Lip movement: working.' : 'Lip movement: not available, showing a still picture.';
    }

    const personName = profile => profile?.name || 'Someone new';
    /** "Ben — last heard today at 17:00" */
    const personLine = (profile, verb, now = Date.now()) => `${personName(profile)} — last ${verb} ${when(profile.lastSeen, now)}`;
    /** "Ben — voice, face, memories" */
    function linkedLine(person) {
        const parts = [];
        if (person.voices?.length) parts.push(person.voices.length === 1 ? 'voice' : plural(person.voices.length, 'voice'));
        if (person.faces?.length) parts.push(person.faces.length === 1 ? 'face' : plural(person.faces.length, 'face'));
        if (person.memory) parts.push('memories');
        return `${person.name} — ${parts.join(', ') || 'nothing matched yet'}`;
    }

    /**
     * People: one row per person (a matched face and voice), then each face or voice that is not
     * matched to anyone yet. Pure: settings.js draws the rows and offers what can be done.
     * @param {{people?:Array, faces?:Array, voices?:Array, counts?:object}} data  people from the
     *   person links; faces and voices are every learned profile (named or not); counts maps a
     *   person's id to how many memories are linked to them (missing when memory is unavailable)
     * @returns {Array<{type:'person'|'face'|'voice', id:string, name:string|null, face:boolean, voice:boolean,
     *   faceIds:string[], voiceIds:string[], memory:object|null, memories:number|null, lastSeen:number}>}
     */
    function peopleRows({ people = [], faces = [], voices = [], counts = {} } = {}) {
        const faceById = new Map(faces.map(p => [p.id, p])), voiceById = new Map(voices.map(p => [p.id, p]));
        const linked = new Set(), rows = [];
        for (const person of people) {
            const faceIds = (person.faces || []).filter(id => faceById.has(id)), voiceIds = (person.voices || []).filter(id => voiceById.has(id));
            [...faceIds, ...voiceIds].forEach(id => linked.add(id));
            if (!faceIds.length && !voiceIds.length) continue;
            const seen = [...faceIds.map(id => faceById.get(id)), ...voiceIds.map(id => voiceById.get(id))].map(p => p.lastSeen || 0);
            const memories = Number.isSafeInteger(counts?.[person.id]) && counts[person.id] >= 0 ? counts[person.id] : null;
            rows.push({ type: 'person', id: person.id, name: person.name, face: faceIds.length > 0, voice: voiceIds.length > 0, faceIds, voiceIds, memory: person.memory || null, memories: person.memory ? memories : null, lastSeen: Math.max(...seen) });
        }
        const loose = (profiles, type) => profiles.filter(p => !linked.has(p.id)).map(p => ({ type, id: p.id, name: p.name || null, face: type === 'face', voice: type === 'voice', faceIds: type === 'face' ? [p.id] : [], voiceIds: type === 'voice' ? [p.id] : [], memory: null, memories: null, lastSeen: p.lastSeen || 0 }));
        // Named people first, alphabetically; then what is not matched yet, most recent first.
        rows.sort((a, b) => a.name.localeCompare(b.name));
        return [...rows, ...[...loose(faces, 'face'), ...loose(voices, 'voice')].sort((a, b) => b.lastSeen - a.lastSeen)];
    }
    /** "12 memories"; nothing when the count is unknown (memory offline or not linked). */
    const memoryCount = row => Number.isSafeInteger(row?.memories) ? plural(row.memories, 'memory', 'memories') : '';
    /** What the row says in words (the screen reader's label; the ticks are drawn separately). */
    function personSummary(row) {
        if (row.type !== 'person') return `${row.name || 'Someone new'}: ${row.type} only, not matched to anyone yet`;
        const has = row.face && row.voice ? 'face and voice learned' : row.face ? 'face learned, no voice yet' : 'voice learned, no face yet';
        const memories = memoryCount(row);
        return `${row.name}: ${has}${memories ? `, ${memories}` : ''}`;
    }
    /** The line under the switch: what is on, in words. */
    function peopleStatus({ faces, voices } = {}) {
        if (!faces || !voices) return '';
        if (faces.enabled && voices.enabled) return 'On. Nodie recognises voices, and faces while the camera is on.';
        if (faces.enabled) return 'On for faces only. Voices are off.';
        if (voices.enabled) return 'On for voices only. Faces are off.';
        return "Off. Nodie isn't recognising anyone. Setting up a face and voice turns this on.";
    }

    const EVENTS = { appeared: 'came into view', 'out-of-view': 'left the view', observed: 'noticed', recognised: 'might be here', 'name-confirmed': 'name confirmed' };
    /** "Today at 17:00 — Ben: came into view (not sure)" */
    const journalLine = (event, now = Date.now()) => `${capital(when(event.at, now))} — ${event.subject}: ${EVENTS[event.kind] || event.kind}${event.uncertain ? ' (not sure)' : ''}`;

    return { when, plural, capital, listStatus, updatesWaiting, updates, updateTitle, health, avatarStatus, personName, personLine, linkedLine, peopleRows, memoryCount, personSummary, peopleStatus, journalLine };
});
