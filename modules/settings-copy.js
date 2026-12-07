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
    const THINKING = { never: 'Never', auto: 'Automatic', always: 'Always' };
    const RETENTION = { 7: 'a week', 30: 'a month', 0: 'until cleared' };
    const NEEDS_ATTENTION = ['update-recommended', 'security-review'];
    const ONLY = { faces: 'Faces only', voices: 'Voices only' };
    const recognition = info => !info ? '' : !info.enabled ? 'Off' : `${ONLY[info.only] || 'On'}${info.count ? ` · ${plural(info.count, 'person', 'people')}` : ''}`;

    /**
     * The value shown beside each row of the section list, keyed by section (`sec-<key>` in
     * settings.html) or group. Missing data gives an empty string, never a guess.
     * @param {{faceOn?:boolean, theme?:string, people?:{enabled:boolean,count:number},
     *   curiosity?:string, thinking?:string, journal?:{enabled:boolean,retentionDays:number}, updates?:number, alerts?:number}} data
     */
    // Settings → Google account (modules/google-settings.js), by sign-in state.
    const GOOGLE = { 'signed-in': 'Signed in', 'signed-out': 'Not signed in', waiting: 'Waiting for the code', unconfigured: 'Not set up' };
    function listStatus(data = {}) {
        const updates = data.updates ? `${plural(data.updates, 'update')}` : '';
        const health = data.alerts ? `${plural(data.alerts, 'thing')} to look at` : '';
        return {
            appearance: data.faceOn === undefined ? '' : !data.faceOn ? 'Hidden' : data.theme ? `Face on · ${data.theme}` : 'Face on',
            people: recognition(data.people),
            questions: CURIOSITY[data.curiosity] || '',
            thinking: THINKING[data.thinking] || '',
            privacy: !data.journal ? '' : data.journal.enabled ? `Log on · ${RETENTION[data.journal.retentionDays] || plural(data.journal.retentionDays, 'day')}` : 'Log off',
            memory: data.memory === undefined ? '' : data.memory === null ? "Can't reach" : `${data.memory.toLocaleString()} ${data.memory === 1 ? 'memory' : 'memories'}`,
            connections: connectionsSummary(data.connections),
            google: GOOGLE[data.google] || '',
            updates, health,
            advanced: updates || health
        };
    }

    /* Connections (lib/connections.js): fixed status codes in, plain words out. Nothing here can
       show an address, a key or a host name: the codes carry none. */
    const CONNECTION_LABELS = { connected: 'Connected', 'set-up': 'Set up', 'not-set-up': 'Not set up', unreachable: "Can't reach", 'needs-fixing': 'Needs fixing', stale: 'Out of date', unknown: "Can't check from here", coming: 'Coming soon', checking: 'Checking…' };
    const CONNECTION_TONES = { connected: 'ok', 'set-up': 'ok', 'not-set-up': 'off', unreachable: 'warn', 'needs-fixing': 'warn', stale: 'warn', unknown: 'unknown', coming: 'off', checking: 'unknown' };
    const DETAIL_LINES = {
        timeout: "It didn't answer in time.",
        'not-ready': "It answered, but says it isn't ready yet.",
        'no-health': "Something answered at that address, but it didn't say whether it's ready.",
        'bad-address': "The voice service address doesn't look right.",
        'not-private': 'Its setup file can be read by other people on this computer. Make it private (chmod 600).',
        invalid: "Its setup file can't be read. Set it up again.",
        'not-applied': "The voice service hasn't been given this setup yet. Choose “Send to the voice service”, then restart the voice service.",
        refused: 'It refused the saved password, key or token.',
        'not-read-only': 'It is not limited to reading, so Nodie will not use it. Set it up again with read-only access.',
        locked: "The saved key can't be unlocked on this computer. Enter it again.",
        'no-server-config': "The voice service keeps this setup itself, and Nodie can't see it from here.",
        'local-partial': "Some of the voice parts on this computer aren't answering.",
        'cant-listen': "It can't start listening on this computer. Nodie tries again every minute.",
        'insecure-remote': 'Its address is outside your home network, so Nodie only connects to it over https. Use an https:// address, or its home-network IP address.',
        'intent-insecure-remote': "Nodie checks each change with the language model first, and that model server is outside your home network on plain http, so every change is refused. Give the model server an https:// address, or its home-network IP address.",
        'intent-remote-host': "Nodie checks each change with the language model first, and that model server is outside your home network while remote AI is off, so every change is refused. Use a model server on your home network, or turn on remote AI."
    };
    const duration = minutes => minutes < 60 ? plural(minutes, 'minute') : minutes < 2880 ? plural(Math.round(minutes / 60), 'hour') : plural(Math.round(minutes / 1440), 'day');
    /**
     * { label, tone: ok|warn|off|unknown, line } for one connection's status. `row` is the
     * connection's own words from its manifest (`copy`: feed, connected, notSetUp, unreachable,
     * details, labels), sent with the connection types; these lines are the shared rest.
     */
    function connectionStatus(item = {}, row = {}) {
        const state = CONNECTION_LABELS[item.state] ? item.state : 'unknown', feed = row.feed === true;
        const own = (row.details || {})[item.detail];
        let label = (row.labels || {})[item.detail] || CONNECTION_LABELS[state], line;
        if (typeof own === 'string') line = own;
        else if (state === 'unreachable' && row.unreachable) line = row.unreachable;
        else if (state === 'connected') {
            const live = !feed || item.detail === 'live';
            if (!live) label = 'Up to date';
            line = !live ? 'Updated in the last few minutes.' : row.connected || (item.place === 'here' ? 'Running on this computer.' : 'Answering now.');
        } else if (state === 'set-up') line = item.place === 'here' ? 'Its setup is on this computer. This shows it is set up, not that it answers.' : 'Set up on this server. This shows it is set up, not that it answers.';
        else if (state === 'not-set-up') line = row.notSetUp || 'Not set up yet.';
        else if (state === 'stale') line = Number.isInteger(item.minutes) ? `Last updated ${duration(item.minutes)} ago, so the job that sends it may have stopped.` : 'Not updated recently.';
        else if (state === 'unreachable') line = DETAIL_LINES[item.detail] || "It isn't answering. It may be switched off.";
        else if (state === 'coming') line = 'Not available yet.';
        else if (state === 'checking') line = '';
        else line = DETAIL_LINES[item.detail] || (state === 'unknown' ? "Nodie couldn't check this." : 'Something is wrong with its setup.');
        return { label, tone: CONNECTION_TONES[state], line };
    }
    /* Results of Test, Save, Remove and "Send to the voice service" (lib/connection-store.js codes). */
    const RESULTS = {
        ok: ['ok', 'It works.'], saved: ['ok', 'Saved.'], removed: ['ok', 'Removed.'], 'not-saved': ['off', 'Nothing was saved for this.'],
        applied: ['ok', 'The voice service has been given your connections.'],
        invalid: ['warn', "Something here doesn't look right. Check each field."],
        'missing-secret': ['warn', 'Fill in every field, including the key or password.'],
        'address-changed': ['warn', 'The address has changed, so enter the key or password again. A saved one is only used for the address it was saved with.'],
        'not-allowed': ['warn', "Nodie won't make that call: it only reads."],
        'rpc-error': ['warn', 'It answered with an error. Check that it has finished starting.'],
        failed: ['warn', "That didn't work. Try again."],
        'no-keyring': ['warn', "This computer has no keyring Nodie can use, so keys and passwords can't be saved here."],
        locked: ['warn', "The saved key can't be unlocked on this computer. Enter it again."],
        'remote-host': ['warn', 'That address is not on your home network. Nodie only connects to computers at home.'],
        'insecure-remote': ['warn', 'That address is outside your home network, so Nodie only connects to it over https. Use an https:// address, or its home-network IP address.'],
        unreachable: ['warn', "Nodie couldn't reach it. Check the address and that it is switched on."],
        timeout: ['warn', "It didn't answer in time."],
        'refused-credentials': ['warn', 'It refused the key, token or password.'],
        quota: ['warn', "The day's allowance of requests is used up. Try again tomorrow."],
        'bad-reply': ['warn', "Something answered, but not in the way Nodie expected. Check the address."],
        // Neutral words for codes several connections can give; a connection's own sentence is in
        // its manifest (copy.results) and never shows for another connection.
        tls: ['warn', "Its certificate doesn't match. Paste the certificate again."],
        'not-restricted': ['warn', 'Not saved: this account can do more than read. Give Nodie one that can only read (see the guide).'],
        'not-whitelisted': ['warn', 'It refused a reading call. Check what this account is allowed to do (see the guide).'],
        'not-read-only': ['warn', 'Not saved: that key can do more than read. Use a read-only key.'],
        'bad-macaroon': ['warn', "That key doesn't look right. Check it and paste it again."],
        'bad-certificate': ['warn', 'Paste the whole certificate, from -----BEGIN CERTIFICATE----- to -----END CERTIFICATE-----.'],
        'no-server-config': ['warn', "The voice service's setup isn't on this computer, so Nodie can't give it these connections."]
    };
    /**
     * { tone, text } for one result; "restart" adds the step that applies it, "remote" a warning.
     * `row` is the connection's manifest copy: its `results` replace the shared sentence for a code.
     */
    function connectionResult(result = {}, row = {}) {
        const own = (row.results || {})[result.code];
        const [sharedTone, sharedText] = RESULTS[result.code] || ['warn', "That didn't work. Try again."];
        const tone = typeof own === 'string' && !RESULTS[result.code] ? 'warn' : sharedTone, text = typeof own === 'string' ? own : sharedText;
        const parts = [text];
        if (result.warning === 'remote') parts.push('This address is outside your home network.');
        if (result.restartService) parts.push('Restart the voice service to apply them.');
        else if (result.send) parts.push('Then choose “Send to the voice service” and restart the voice service to apply it.');
        else if (result.restartNodie) parts.push('Restart Nodie to start using it.');
        return { tone, text: parts.join(' ') };
    }

    /**
     * Asked before Remove. With the voice service, the key is also in its config (generated/mcp.json)
     * and stays there until the next Send.
     */
    const connectionRemoveQuestion = voiceService => voiceService
        ? "Remove this connection? Nodie stops using it and deletes its saved key here. The key stays in the voice service's config until you next Send."
        : 'Remove this connection? Nodie stops using it and deletes its saved key.';
    /** The value beside "Connections" in the TV list: what needs looking at, else how many work. */
    function connectionsSummary(items) {
        if (!Array.isArray(items)) return '';
        const attention = items.filter(item => ['unreachable', 'needs-fixing', 'stale'].includes(item.state)).length;
        if (attention) return `${plural(attention, 'thing')} to look at`;
        const working = items.filter(item => ['connected', 'set-up'].includes(item.state)).length;
        return working ? `${working} set up` : '';
    }

    /** How many containers in a security status need the owner's attention. */
    const updatesWaiting = status => (status?.containers || []).filter(item => NEEDS_ATTENTION.includes(item.status)).length;

    /** "5 minutes ago" from 2 to 59 minutes; otherwise as `when` ("just now", "today at 16:00", "on 3 Dec"). */
    function ago(value, now = Date.now()) {
        const minutes = Math.floor((now - new Date(value).getTime()) / 60000);
        if (minutes >= 2 && minutes < 60) return `${minutes} minutes ago`;
        return when(value, now);
    }

    /* Updates. The scanner (security/monitor.js) reports the services Nodie runs on; these turn its
       findings into something a family can read from the sofa. Nothing here shows paths, hosts,
       digests or the scanner's own reasons, which are written for engineers. */
    const imageTag = image => { const ref = String(image || ''); if (ref.includes('@')) return null; const colon = ref.lastIndexOf(':'); return colon > ref.lastIndexOf('/') ? ref.slice(colon + 1) : null; };
    /** "v0.5.1" and "n8n@1.70.2" read as "0.5.1" and "1.70.2"; tags that are not versions ("latest") give null. */
    const versionOf = tag => { const text = String(tag || '').replace(/^(v|[a-z0-9-]+@)/i, ''); return /^\d+(\.\d+)*([-.][\w.]+)?$/.test(text) ? text : null; };
    // Products whose names are not just capitalised words, for services the scanner has no title for.
    const KNOWN_NAMES = { musetalk: 'MuseTalk', unmute: 'Unmute', ollama: 'Ollama', n8n: 'n8n', lnbits: 'LNbits', lnd: 'LND', btcpay: 'BTCPay', btcpayserver: 'BTCPay Server', bitcoind: 'Bitcoin Core', clightning: 'Core Lightning', nodie: 'Nodie', reverie: 'Reverie', jellyfin: 'Jellyfin' };
    const tidy = name => {
        const words = String(name || '').replace(/^\//, '').replace(/[-_]\d+$/, '').split(/[-_\s]+/).filter(Boolean);
        return words.map((word, i) => KNOWN_NAMES[word.toLowerCase()] || (i ? word.toLowerCase() : capital(word.toLowerCase()))).join(' ');
    };
    /**
     * The product's name when the scanner knows it ("BTCPay Server"), otherwise a tidied service name
     * ("unmute-backend-1" → "Unmute backend", "musetalk-1" → "MuseTalk"). `displayName` (set by `updates`
     * when two services are the same product) wins.
     */
    function partName(item = {}) {
        if (item.displayName) return item.displayName;
        if (item.title) return item.title;
        return tidy(item.name) || 'A service';
    }
    /** Names for a list of services; two of the same product are told apart by their service names ("LND (lnd mainnet)"). */
    function withNames(items) {
        const count = {};
        for (const item of items) count[partName(item)] = (count[partName(item)] || 0) + 1;
        return items.map(item => count[partName(item)] > 1 && item.title ? { ...item, displayName: `${item.title} (${tidy(item.name).toLowerCase()})` } : item);
    }
    const list = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;

    /**
     * One card per update: its name, a badge, and what is on offer. Two different things look alike:
     * a newer copy (rebuild) of the version you have, which Nodie can install, and a newer version,
     * which is moved to by hand. Only a newer version gets the "from → to" line.
     */
    function updateCard(item = {}) {
        const from = versionOf(imageTag(item.image)), to = versionOf(item.latest);
        const newer = from && to && from !== to;
        // The registry's copy of the configured tag differs from the running one.
        const refresh = item.digestMatches === false;
        const security = item.status === 'security-review';
        const change = newer && !refresh ? `${from} → ${to}` : refresh && from ? `${from} (newer copy)` : null;
        const offer = newer && refresh ? `A newer copy of ${from} is ready to install. Version ${to} is also out; moving to it is done by hand.`
            : newer ? 'A newer version is out. Moving to it is done by hand.'
                : refresh && from ? `A newer copy of ${from} is ready to install.`
                    : `A newer copy is available${to ? ` (latest release ${to})` : ''}.`;
        const detail = security ? `Has a known security problem. Update it soon.` : offer;
        return { name: partName(item), badge: security ? 'Security fix' : newer && !refresh ? 'New version' : 'Update', security, change, detail };
    }

    /**
     * The Updates screen: a short headline with a tone (for its dot), a detail line, the updates to
     * act on (security fixes first), and the rest in short lists.
     */
    function updates(status = {}, now = Date.now()) {
        const items = withNames(status.containers || []);
        const attention = items.filter(item => NEEDS_ATTENTION.includes(item.status))
            .sort((a, b) => (b.status === 'security-review') - (a.status === 'security-review'));
        const unknown = items.filter(item => item.status === 'unknown');
        // The scanner knows how to check a product it has a title for; a failure there is worth saying.
        const failed = unknown.filter(item => item.title), unchecked = unknown.filter(item => !item.title);
        const fine = items.filter(item => !attention.includes(item) && !unknown.includes(item));
        const current = fine.length;
        const checked = status.checkedAt ? `Checked ${ago(status.checkedAt, now)}` : '';
        const every = Number.isFinite(status.intervalHours) ? `Nodie checks every ${plural(status.intervalHours, 'hour')}` : '';
        let headline, detail, tone;
        if (status.state === 'scanning') { headline = 'Checking for updates…'; detail = 'This can take a minute.'; tone = 'busy'; }
        else if (status.state === 'unknown') {
            headline = "Couldn't check for updates"; tone = 'off';
            detail = /^Docker\b/.test(status.error || '')
                ? "Nodie can't reach Docker, which runs her services. Make sure it's running, then choose Check now."
                : 'Choose Check now to try again. If it keeps happening, check this computer is online.';
        } else if (!status.checkedAt) { headline = 'Not checked yet'; detail = 'Choose Check now to look for updates.'; tone = 'idle'; }
        else if (attention.length) {
            const fixes = attention.filter(item => item.status === 'security-review').length;
            headline = `${capital(plural(attention.length, 'update'))} available`; tone = fixes ? 'off' : 'warn';
            detail = [!fixes ? '' : attention.length === 1 ? "It's a security fix" : fixes === 1 ? '1 is a security fix' : `${fixes} are security fixes`, checked].filter(Boolean).join(' · ');
        } else { headline = 'Everything is up to date'; detail = [checked, every].filter(Boolean).join(' · '); tone = 'ok'; }
        const named = item => { const version = versionOf(imageTag(item.image)) || versionOf(item.latest); return version && item.status === 'version-current' ? `${partName(item)} ${version}` : partName(item); };
        const others = [];
        if (failed.length) others.push(`Couldn't check just now: ${list(failed.map(partName))}. Nodie will try again later.`);
        if (fine.length) others.push(`Up to date: ${list(fine.map(named))}.`);
        if (unchecked.length) others.push(`Nodie doesn't check ${unchecked.length === 1 ? 'this' : 'these'} for updates: ${list(unchecked.map(partName))}.`);
        return { headline, detail, tone, attention, unknown, failed, unchecked, current, others };
    }

    const MANUAL = {
        'new-version': (name, plan) => `Moving ${name}${versionOf(plan.current) && versionOf(plan.latest) ? ` from ${versionOf(plan.current)} to ${versionOf(plan.latest)}` : ' to a new version'} is a bigger change, so it's done with its makers' own update guide.`,
        managed: name => `${name} has its own way of updating, so it's done with its makers' guide.`,
        changed: name => `A newer download of ${name} appeared while Nodie was looking. Choose Check now, then look at this update again.`,
        other: name => `Nodie can't install this one for you, so ${name} is updated with its makers' guide.`
    };
    const planName = plan => partName({ displayName: plan.displayName, title: plan.title, name: plan.name });
    /** The version a plan keeps and the newer one it does not move to, when both are known and differ. */
    const versions = plan => { const from = versionOf(plan.current), to = versionOf(plan.latest); return from && to && from !== to ? { from, to } : null; };
    /**
     * What a reviewed plan will do, as a short list of steps instead of the scanner's summary.
     * Installing only fetches a newer copy of the configured version (security/monitor.js pins the
     * registry's build of the same tag), so it never promises a move to a newer version.
     */
    function updatePlan(plan = {}) {
        const name = planName(plan), jump = versions(plan);
        if (plan.executable) return {
            heading: `What happens when you install`,
            intro: jump ? `This installs a newer copy of ${name} ${jump.from}. It doesn't move it to ${jump.to}: that's done by hand with its makers' guide.` : '',
            steps: [jump ? `Nodie downloads the newest copy of ${name} ${jump.from}.` : `Nodie downloads the newer copy of ${name}.`, `${name} restarts. It's unavailable for a minute or two.`, `Nodie checks ${name} is running again.`],
            note: "Usually takes a few minutes. Nothing else is restarted. You'll be asked to confirm first.",
            action: jump ? `Install newer copy of ${jump.from}` : 'Install update'
        };
        return {
            heading: `Update ${name} by hand`,
            intro: (MANUAL[plan.manual] || MANUAL.other)(name, plan),
            steps: ["Nodie opens the update guide in your web browser.", 'Follow the steps there. Nodie changes nothing herself.'],
            note: '',
            action: 'Open the update guide'
        };
    }
    /** What happened, after Install or Open the update guide. */
    function updateResult(result = {}, plan = {}) {
        const name = planName(plan), jump = versions(plan);
        if (result.status === 'verified') return { tone: 'ok', text: jump
            ? `${name} ${jump.from} is refreshed and running again. It's still on ${jump.from}: moving to ${jump.to} is done by hand with its makers' guide.`
            : `${name} is updated and running again. It's worth checking it still works as you expect.` };
        if (result.status === 'cancelled') return { tone: 'idle', text: 'Nothing was changed.' };
        if (result.status === 'manual') return { tone: 'idle', text: `The update guide for ${name} is open in your web browser. Nothing was changed here.` };
        return { tone: 'idle', text: 'Finished.' };
    }
    /** An update that could not be reviewed or installed: what happened and what to do, never the raw error. */
    function updateFailure(message, plan = {}) {
        const text = String(message || ''), name = planName(plan);
        const sentence = /configuration changed/i.test(text) ? `${name}'s setup changed since you looked, so nothing was installed. Choose Check now, then look again.`
            : /during preflight/.test(text) ? `${name} changed since you looked, so nothing was installed. Choose Check now, then look again.`
            : /during pull/.test(text) ? `The download didn't finish, so nothing was installed. ${name} is still running as before. Try again later.`
                : /during restart/.test(text) ? `${name} didn't start again properly after the update. It may not be running: please check it.`
                    : /during verification/.test(text) ? `${name} restarted, but Nodie couldn't confirm it's on the new version. Please check it's working.`
                        : /expired/.test(text) ? 'That was more than 10 minutes ago. Choose See what will change again.'
                            : /fresh scan|Registry changed|scan again/i.test(text) ? 'The last check is out of date. Choose Check now, then look again.'
                                : /already in progress/.test(text) ? 'Another update is being installed. Wait for it to finish.'
                                    : /No current recommendation/.test(text) ? 'This update is no longer waiting. Choose Check now to see the latest.'
                                        : "The update couldn't be installed. Nothing else was tried.";
        return { tone: 'off', text: sentence };
    }

    const ALERTS = {
        unhealthy: 'is not responding properly', 'out-of-memory': 'ran out of memory', stopped: 'has stopped',
        'restart-loop': 'keeps restarting', restarted: 'restarted', 'new-container': 'is new'
    };
    // Why the check couldn't be made (lib/diagnostics.js REASONS).
    const UNAVAILABLE = {
        'status-job-missing': "Nodie can't check: the server's status job isn't running.",
        'status-job-stopped': "Nodie can't check: the server's status job has stopped.",
        'status-file-unreadable': "Nodie can't check: the server's status file can't be read.",
        'host-unchecked': "Nodie can't check: the server couldn't look at its services."
    };
    // Why the check couldn't be made (lib/diagnostics.js REASONS).
    const UNAVAILABLE = {
        'status-job-missing': "Nodie can't check: the server's status job isn't running.",
        'status-job-stopped': "Nodie can't check: the server's status job has stopped.",
        'status-file-unreadable': "Nodie can't check: the server's status file can't be read.",
        'host-unchecked': "Nodie can't check: the server couldn't look at its services."
    };
    /** System health: one sentence, then one short line for each thing to look at (critical server problems first). */
    function health(status = {}, now = Date.now()) {
        const problems = Array.isArray(status.serverProblems) ? status.serverProblems.filter(p => p?.summary) : [];
        // A server problem about the same service says more than the container alert, so it replaces it.
        const alerts = (status.alerts || []).filter(alert => !problems.some(p => p.component && p.component === alert.service));
        const items = [...problems.map(p => capital(String(p.summary))), ...alerts.map(alert => alert.code === 'resource-pressure' ? 'This computer is running low on memory or is very busy'
            : ALERTS[alert.code] ? `${alert.service} ${ALERTS[alert.code]}` : `${alert.service}: ${alert.message}`)];
        const checked = status.checkedAt ? ` Checked ${when(status.checkedAt, now)}.` : '';
        const headline = status.state === 'unavailable' ? `${UNAVAILABLE[status.reason] || "Nodie can't check right now."}${checked}`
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
        if (faces.enabled) return 'Faces only. Turn this on to recognise voices too.';
        if (voices.enabled) return 'Voices only. Turn this on to recognise faces too.';
        return "Off. Nodie isn't recognising anyone. Setting up a face and voice turns this on.";
    }

    const EVENTS = { appeared: 'came into view', 'out-of-view': 'left the view', observed: 'noticed', recognised: 'might be here', 'name-confirmed': 'name confirmed' };
    /** "Today at 17:00 — Ben: came into view (not sure)" */
    const journalLine = (event, now = Date.now()) => `${capital(when(event.at, now))} — ${event.subject}: ${EVENTS[event.kind] || event.kind}${event.uncertain ? ' (not sure)' : ''}`;

    /**
     * The Sonarr/Radarr listener in one line: "Listening on 127.0.0.1:8798. Last heard from Sonarr today at 17:00."
     * Never titles: only the source and what was done with it.
     */
    const MEDIA_SOURCES = { sonarr: 'Sonarr', radarr: 'Radarr' };
    const MEDIA_OUTCOMES = { test: ' (a test)', 'test-announced': ' (a test)', upgrade: ' (an upgrade, not announced)', 'event-type': ' (not a new download, not announced)', duplicate: ' (already announced)', invalid: ' (not understood)', disabled: ' (switched off)' };
    const MEDIA_ERRORS = { EADDRNOTAVAIL: 'that address is not on this computer yet', EADDRINUSE: 'the port is in use', EACCES: 'not allowed' };
    /** "Hey Nodie" wake word status line (lib/wake-word.js status()). */
    const WAKE_LINES = {
        listening: 'Listening for "Hey Nodie" on the microphone Sofa shares. Sofa shows a dot while it does.',
        waiting: 'Waiting for Sofa to share its microphone (needs a Sofa with the wake word).',
        'on-screen': 'Paused while Nodie is on screen: her own microphone is listening.',
        'not-home': 'Paused: listens only on the Sofa home screen.',
        'not-installed': 'Needs setting up first: run scripts/setup-wake-word.sh (see the wake word guide).',
        'engine-missing': 'Needs setting up first: run scripts/setup-wake-word.sh (see the wake word guide).',
        'model-failed': "The wake word model couldn't be loaded. Run scripts/setup-wake-word.sh again.",
        'detector-failed': "The wake word detector stopped. Sofa will try again shortly.",
        'detector-exited': "The wake word detector stopped. Sofa will try again shortly."
    };
    function wakeWordStatus(status) {
        if (!status || status.state === 'off') return '';
        return WAKE_LINES[status.code] || (status.state === 'listening' ? WAKE_LINES.listening : 'Starting…');
    }
    function mediaStatus(status, now = Date.now()) {
        if (!status) return '';
        const last = status.last && MEDIA_SOURCES[status.last.source] ? ` Last heard from ${MEDIA_SOURCES[status.last.source]} ${when(status.last.at, now)}${MEDIA_OUTCOMES[status.last.outcome] || ''}.` : '';
        switch (status.state) {
            case 'listening': return `Listening on ${status.host}:${status.port}.${last || ' Nothing received yet.'}`;
            case 'needs-secret': return 'Not set up: add MEDIA_WEBHOOK_SECRET (at least 16 characters) to .env and restart Nodie.';
            case 'invalid-address': return 'Not listening: MEDIA_WEBHOOK_HOST or MEDIA_WEBHOOK_PORT in .env is not allowed.';
            case 'error': return `Can't listen on ${status.host}:${status.port} (${MEDIA_ERRORS[status.code] || 'failed'}). Trying again every minute.`;
            default: return 'Off.';
        }
    }

    return { when, ago, plural, capital, listStatus, connectionStatus, connectionsSummary, connectionResult, connectionRemoveQuestion, mediaStatus, wakeWordStatus, updatesWaiting, updates, partName, updateCard, updatePlan, updateResult, updateFailure, health, avatarStatus, personName, personLine, linkedLine, peopleRows, memoryCount, personSummary, peopleStatus, journalLine };
});
