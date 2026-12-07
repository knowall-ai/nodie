const test = require('node:test');
const assert = require('node:assert/strict');
const copy = require('../../modules/settings-copy');

// Local times, so the expectations hold in any time zone.
const now = new Date(2026, 11, 7, 18, 0).getTime();
const at = (day, hour, minute = 0, month = 11, year = 2026) => new Date(year, month, day, hour, minute).toISOString();

test('dates read as a person would say them', () => {
    assert.equal(copy.when(at(7, 17), now), 'today at 17:00');
    assert.equal(copy.when(at(7, 9, 5), now), 'today at 09:05');
    assert.equal(copy.when(new Date(now - 30000).toISOString(), now), 'just now');
    assert.equal(copy.when(at(6, 23, 59), now), 'yesterday at 23:59');
    assert.equal(copy.when(at(3, 12), now), 'on 3 Dec');
    assert.equal(copy.when(at(28, 12, 0, 10, 2025), now), 'on 28 Nov 2025');
    for (const nothing of [null, undefined, '', 'not a date']) assert.equal(copy.when(nothing, now), 'never');
    assert.equal(copy.when(new Date(2026, 11, 7, 17, 0).getTime(), now), 'today at 17:00', 'a timestamp works too');
});

test('plurals are written out, never "profile(s)"', () => {
    assert.equal(copy.plural(1, 'note'), '1 note');
    assert.equal(copy.plural(0, 'note'), '0 notes');
    assert.equal(copy.plural(3, 'person', 'people'), '3 people');
    assert.equal(copy.plural(1, 'person', 'people'), '1 person');
});

test('section list status: what is on, how many people, what needs attention', () => {
    const status = copy.listStatus({
        faceOn: true, people: { enabled: true, count: 3 }, curiosity: 'low',
        journal: { enabled: true, retentionDays: 7 }, updates: 2, alerts: 1, memory: 1234, google: 'signed-out'
    });
    assert.deepEqual(status, { appearance: 'Face on', people: 'On · 3 people', questions: 'Rarely', thinking: '', privacy: 'Log on · a week', memory: '1,234 memories', connections: '', google: 'Not signed in', updates: '2 updates', health: '1 thing to look at', advanced: '2 updates' });
    assert.equal(copy.listStatus({ memory: 1 }).memory, '1 memory');
    assert.equal(copy.listStatus({ memory: null }).memory, "Can't reach", 'memory unreachable');
    assert.equal(copy.listStatus({ faceOn: false }).appearance, 'Hidden');
    assert.equal(copy.listStatus({ google: 'signed-in' }).google, 'Signed in');
    assert.equal(copy.listStatus({ google: 'unconfigured' }).google, 'Not set up');
    assert.equal(copy.listStatus({}).google, '', 'Google state not loaded yet');
    assert.equal(copy.listStatus({ people: { enabled: true, count: 1 } }).people, 'On · 1 person');
    assert.equal(copy.listStatus({ people: { enabled: true, count: 0 } }).people, 'On');
    assert.equal(copy.listStatus({ people: { enabled: false, count: 2 } }).people, 'Off');
    assert.equal(copy.listStatus({ people: { enabled: true, only: 'voices', count: 2 } }).people, 'Voices only · 2 people');
    assert.equal(copy.listStatus({ people: { enabled: true, only: 'faces', count: 0 } }).people, 'Faces only');
    assert.equal(copy.listStatus({ journal: { enabled: false, retentionDays: 30 } }).privacy, 'Log off');
    assert.equal(copy.listStatus({ journal: { enabled: true, retentionDays: 0 } }).privacy, 'Log on · until cleared');
    assert.equal(copy.listStatus({ journal: { enabled: true, retentionDays: 30 } }).privacy, 'Log on · a month');
    assert.equal(copy.listStatus({ updates: 1 }).advanced, '1 update');
    assert.equal(copy.listStatus({ alerts: 2 }).advanced, '2 things to look at', 'health shows on Advanced when there are no updates');
    assert.ok(Object.values(copy.listStatus({})).every(value => value === ''), 'nothing is guessed before the data has loaded');
    assert.deepEqual(['never', 'auto', 'always', 'bogus'].map(thinking => copy.listStatus({ thinking }).thinking), ['Never', 'Automatic', 'Always', '']);
    assert.deepEqual(['off', 'observe', 'low', 'normal', 'high'].map(curiosity => copy.listStatus({ curiosity }).questions), ['Never', 'Test mode', 'Rarely', 'Sometimes', 'Often']);
});

test('updates: a short headline with a tone, what to act on first, and the rest in a few words', () => {
    const containers = [
        { name: 'unmute-backend-1', image: 'unmute-backend:local', status: 'unknown' },
        { name: 'n8n', title: 'n8n', image: 'n8nio/n8n:latest', latest: 'n8n@1.70.2', status: 'update-recommended' },
        { name: 'btcpayserver_btcpayserver_1', title: 'BTCPay Server', image: 'btcpayserver/btcpayserver:2.4.1', latest: 'v2.4.2', status: 'security-review' },
        { name: 'lnbits', title: 'LNbits', image: 'lnbits/lnbits:v1.0.0', status: 'unknown' },
        { name: 'ollama', title: 'Ollama', image: 'ollama/ollama:0.5.1', latest: 'v0.5.1', status: 'version-current' }
    ];
    const summary = copy.updates({ state: 'partial', checkedAt: at(7, 16), intervalHours: 6, containers }, now);
    assert.equal(summary.headline, '2 updates available');
    assert.equal(summary.detail, '1 is a security fix · Checked today at 16:00');
    assert.equal(summary.tone, 'off');
    assert.deepEqual(summary.attention.map(item => item.name), ['btcpayserver_btcpayserver_1', 'n8n'], 'security fixes first');
    assert.deepEqual(summary.others, [
        "Couldn't check just now: LNbits. Nodie will try again later.",
        'Up to date: Ollama 0.5.1.',
        "Nodie doesn't check this for updates: Unmute backend."
    ]);
    assert.equal(summary.current, 1);
    assert.equal(copy.updatesWaiting({ containers }), 2);
    assert.equal(copy.updatesWaiting(undefined), 0);

    const fine = copy.updates({ state: 'checked', checkedAt: new Date(now - 5 * 60000).toISOString(), intervalHours: 6, containers: [containers[4]] }, now);
    assert.deepEqual([fine.headline, fine.detail, fine.tone], ['Everything is up to date', 'Checked 5 minutes ago · Nodie checks every 6 hours', 'ok']);
    assert.equal(copy.updates({ state: 'partial', checkedAt: at(7, 16), containers: [containers[1]] }, now).detail, 'Checked today at 16:00', 'an ordinary update is not called a security fix');
    assert.equal(copy.updates({ state: 'partial', checkedAt: at(7, 16), containers: [containers[2]] }, now).detail, "It's a security fix · Checked today at 16:00");
    assert.equal(copy.updates({ state: 'not-checked', checkedAt: null, containers: [] }, now).headline, 'Not checked yet');
    assert.equal(copy.updates({ state: 'checked', checkedAt: null, containers: [] }, now).headline, 'Not checked yet', 'never "checked" and "not yet checked" at once');
    assert.deepEqual(copy.updates({ state: 'scanning', containers: [] }, now).tone, 'busy');

    const docker = copy.updates({ state: 'unknown', error: 'Docker ps failed or timed out; check Docker access and connectivity.', checkedAt: at(7, 16) }, now);
    assert.equal(docker.headline, "Couldn't check for updates");
    assert.equal(docker.detail, "Nodie can't reach Docker, which runs her services. Make sure it's running, then choose Check now.");
    const other = copy.updates({ state: 'unknown', error: 'ENOENT: /home/someone/.config/x', checkedAt: at(7, 16) }, now);
    assert.doesNotMatch(other.detail, /ENOENT|home/, 'raw errors (which can name paths) are never shown');
});

test('update cards: product names and versions, not service names or the scanner\'s reasons', () => {
    assert.equal(copy.partName({ name: 'unmute-backend-1' }), 'Unmute backend');
    assert.equal(copy.partName({ name: '/musetalk_1' }), 'MuseTalk', 'proper product casing');
    assert.equal(copy.partName({ name: 'nodie-lnbits-extra-2' }), 'Nodie LNbits extra');
    assert.equal(copy.partName({ name: 'btcpayserver_btcpayserver_1', title: 'BTCPay Server' }), 'BTCPay Server');
    assert.deepEqual(copy.updateCard({ title: 'Ollama', image: 'ollama/ollama:0.4.7', latest: 'v0.5.1', status: 'update-recommended' }),
        { name: 'Ollama', badge: 'New version', security: false, change: '0.4.7 → 0.5.1', detail: 'A newer version is out. Moving to it is done by hand.' });
    // A newer build of the pinned 0.4.7 tag, with 0.5.1 also out: what can be installed is the copy, not the jump.
    assert.deepEqual(copy.updateCard({ title: 'Ollama', image: 'ollama/ollama:0.4.7', latest: 'v0.5.1', digestMatches: false, status: 'update-recommended' }),
        { name: 'Ollama', badge: 'Update', security: false, change: '0.4.7 (newer copy)', detail: 'A newer copy of 0.4.7 is ready to install. Version 0.5.1 is also out; moving to it is done by hand.' });
    assert.equal(copy.updateCard({ title: 'Ollama', image: 'ollama/ollama:0.5.1', latest: 'v0.5.1', digestMatches: false, status: 'update-recommended' }).detail, 'A newer copy of 0.5.1 is ready to install.');
    assert.deepEqual(copy.updateCard({ title: 'n8n', image: 'n8nio/n8n:latest', latest: 'n8n@1.70.2', status: 'update-recommended' }),
        { name: 'n8n', badge: 'Update', security: false, change: null, detail: 'A newer copy is available (latest release 1.70.2).' });
    const fix = copy.updateCard({ title: 'BTCPay Server', image: 'registry.example:5000/btcpayserver/btcpayserver:2.4.1', latest: 'v2.4.2', status: 'security-review' });
    assert.deepEqual([fix.badge, fix.change, fix.detail], ['Security fix', '2.4.1 → 2.4.2', 'Has a known security problem. Update it soon.']);
    assert.doesNotMatch(JSON.stringify(fix), /registry|5000/, 'no registry host on screen');
    assert.equal(copy.updateCard({ name: 'x', image: 'x@sha256:abc', status: 'update-recommended' }).detail, 'A newer copy is available.');
});

test('update plans: numbered steps, what restarts and how long, and one action', () => {
    const install = copy.updatePlan({ title: 'n8n', name: 'n8n', current: 'latest', latest: 'n8n@1.70.2', executable: true, summary: 'Context: default\nTarget: n8nio/n8n@sha256:abc' });
    assert.equal(install.action, 'Install update');
    assert.deepEqual(install.steps, ['Nodie downloads the newer copy of n8n.', "n8n restarts. It's unavailable for a minute or two.", 'Nodie checks n8n is running again.']);
    assert.match(install.note, /few minutes.*Nothing else is restarted.*confirm first/);
    assert.doesNotMatch(JSON.stringify(install), /sha256|Context|Target/, 'the scanner summary stays for the approval dialog');
    const byHand = copy.updatePlan({ title: 'Ollama', current: '0.4.7', latest: 'v0.5.1', executable: false, manual: 'new-version' });
    assert.equal(byHand.heading, 'Update Ollama by hand');
    assert.equal(byHand.intro, "Moving Ollama from 0.4.7 to 0.5.1 is a bigger change, so it's done with its makers' own update guide.");
    assert.equal(byHand.action, 'Open the update guide');
    assert.match(copy.updatePlan({ title: 'BTCPay Server', executable: false, manual: 'managed' }).intro, /^BTCPay Server has its own way of updating/);
    assert.match(copy.updatePlan({ name: 'lnbits', executable: false, manual: 'changed' }).intro, /Choose Check now/);
    assert.match(copy.updatePlan({ name: 'lnbits', executable: false }).intro, /can't install this one/);
    assert.equal(install.intro, '', 'a floating tag has no version to jump');

});

test('installing a newer copy of a pinned version never promises the newer version', () => {
    const plan = { title: 'Ollama', name: 'ollama', current: '0.4.7', latest: 'v0.5.1', executable: true };
    const words = copy.updatePlan(plan);
    assert.equal(words.intro, "This installs a newer copy of Ollama 0.4.7. It doesn't move it to 0.5.1: that's done by hand with its makers' guide.");
    assert.equal(words.steps[0], 'Nodie downloads the newest copy of Ollama 0.4.7.');
    assert.equal(words.action, 'Install newer copy of 0.4.7');
    assert.doesNotMatch([...words.steps, words.action].join(' '), /0\.5\.1/, 'no step or button mentions the version it will not install');
    assert.equal(copy.updateResult({ status: 'verified' }, plan).text, "Ollama 0.4.7 is refreshed and running again. It's still on 0.4.7: moving to 0.5.1 is done by hand with its makers' guide.");
    assert.equal(copy.updatePlan({ ...plan, current: '0.5.1' }).action, 'Install update', 'same version: an ordinary install');
});

test('two services of the same product are told apart', () => {
    const summary = copy.updates({ state: 'checked', checkedAt: at(7, 16), containers: [
        { id: 'a', name: 'lnd-mainnet', title: 'LND', image: 'lightninglabs/lnd:v0.18.0', latest: 'v0.18.3', status: 'update-recommended' },
        { id: 'b', name: 'lnd_testnet_1', title: 'LND', image: 'lightninglabs/lnd:v0.18.0', latest: 'v0.18.3', status: 'update-recommended' },
        { id: 'c', name: 'ollama', title: 'Ollama', image: 'ollama/ollama:0.5.1', latest: 'v0.5.1', status: 'version-current' }
    ] }, now);
    assert.deepEqual(summary.attention.map(item => copy.updateCard(item).name), ['LND (lnd mainnet)', 'LND (lnd testnet)']);
    assert.deepEqual(summary.others, ['Up to date: Ollama 0.5.1.'], 'a single product keeps its plain name');
    assert.equal(copy.updatePlan({ title: 'LND', displayName: 'LND (lnd testnet)', executable: true }).steps[1], "LND (lnd testnet) restarts. It's unavailable for a minute or two.");
});

test('update results and failures say what happened and what to do', () => {
    const plan = { title: 'n8n' };
    assert.equal(copy.updateResult({ status: 'verified', message: 'Pinned image is running and Compose health checks passed' }, plan).text, "n8n is updated and running again. It's worth checking it still works as you expect.");
    assert.equal(copy.updateResult({ status: 'cancelled' }, plan).text, 'Nothing was changed.');
    assert.match(copy.updateResult({ status: 'manual' }, plan).text, /guide for n8n is open in your web browser\. Nothing was changed here\./);
    const failure = phase => copy.updateFailure(`Update failed during ${phase}. Inspect the service; no automatic rollback was attempted. Docker pull failed or timed out.`, plan).text;
    assert.equal(failure('pull'), "The download didn't finish, so nothing was installed. n8n is still running as before. Try again later.");
    assert.match(failure('preflight'), /nothing was installed/);
    assert.equal(copy.updateFailure('Update failed during pull. Inspect the service; no automatic rollback was attempted. Compose configuration changed during download', plan).text,
        "n8n's setup changed since you looked, so nothing was installed. Choose Check now, then look again.", 'not "the download didn\'t finish"');
    assert.match(failure('restart'), /may not be running/);
    assert.match(failure('verification'), /couldn't confirm/);
    assert.match(copy.updateFailure('Update plan expired; review again', plan).text, /See what will change again/);
    assert.match(copy.updateFailure('Run a fresh scan first', plan).text, /Check now/);
    assert.doesNotMatch(copy.updateFailure("ENOENT: no such file '/srv/compose.yml'", plan).text, /srv|ENOENT/);
    assert.equal(copy.updateFailure('x', plan).tone, 'off');
    assert.equal(copy.ago(new Date(now - 12 * 60000).toISOString(), now), '12 minutes ago');
    assert.equal(copy.ago(at(7, 9), now), 'today at 09:00');
});

test('system health: plain sentences instead of raw data', () => {
    const summary = copy.health({ state: 'checked', checkedAt: at(7, 18), containers: 11, availableMemoryMB: 18432, alerts: [
        { code: 'restarted', service: 'musetalk', message: 'Container restarted since the previous sample.' },
        { code: 'unhealthy', service: 'ollama', message: 'x' }, { code: 'resource-pressure', service: 'host', message: 'x' },
        { code: 'something-new', service: 'lnd', message: 'Unexpected thing.' }
    ] }, now);
    assert.equal(summary.headline, '4 things to look at. Checked just now.');
    assert.deepEqual(summary.items, ['musetalk restarted', 'ollama is not responding properly', 'This computer is running low on memory or is very busy', 'lnd: Unexpected thing.']);
    assert.equal(summary.detail, '11 services · 18.0 GB memory free');
    assert.equal(copy.health({ state: 'checked', checkedAt: at(7, 17), alerts: [] }, now).headline, 'All good. Checked today at 17:00.');
    assert.equal(copy.health({ state: 'checked', checkedAt: at(7, 17), alerts: [{ code: 'stopped', service: 'a' }] }, now).headline, '1 thing to look at. Checked today at 17:00.');
    assert.equal(copy.health({ state: 'not-checked', checkedAt: null, alerts: [] }, now).headline, 'Not checked yet.');
    assert.equal(copy.health({ state: 'unavailable', checkedAt: at(7, 17) }, now).headline, "Nodie can't check right now. Checked today at 17:00.");
    assert.equal(copy.health({ state: 'unavailable', reason: 'status-job-missing', checkedAt: at(7, 17) }, now).headline, "Nodie can't check: the server's status job isn't running. Checked today at 17:00.");
    assert.equal(copy.health({ state: 'unavailable', reason: 'status-job-stopped' }, now).headline, "Nodie can't check: the server's status job has stopped.");
});

test('system health lists the server\'s own problems first and lets them replace the same service\'s container alert', () => {
    const summary = copy.health({ state: 'checked', checkedAt: at(7, 18), containers: 85, alerts: [{ code: 'stopped', service: 'jellyfin' }, { code: 'unhealthy', service: 'lnd' }],
        serverProblems: [{ severity: 'critical', component: 'jellyfin', summary: 'jellyfin stopped unexpectedly (exit code 1)' }, { severity: 'warning', component: 'disks', summary: 'The raid1 disk is 93% full, 522 GB free' }] }, now);
    assert.equal(summary.headline, '3 things to look at. Checked just now.');
    assert.deepEqual(summary.items, ['Jellyfin stopped unexpectedly (exit code 1)', 'The raid1 disk is 93% full, 522 GB free', 'lnd is not responding properly']);
    assert.equal(copy.health({ state: 'unavailable', reason: 'status-job-missing', serverProblems: [{ severity: 'warning', component: 'backup', summary: 'The last backup is 3 days old' }] }, now).items[0], 'The last backup is 3 days old');
});

test('people and log lines carry no ids, sample counts or raw timestamps', () => {
    assert.equal(copy.personLine({ id: '9f3c21aa', name: 'Ben', voiceSamples: 14, lastSeen: at(7, 17) }, 'heard', now), 'Ben — last heard today at 17:00');
    assert.equal(copy.personLine({ id: 'c41d9e02', name: '', lastSeen: at(6, 12) }, 'seen', now), 'Someone new — last seen yesterday at 12:00');
    assert.equal(copy.linkedLine({ name: 'Ben', faces: [{}], voices: [{}], memory: { name: 'Ben Weeks' } }), 'Ben — voice, face, memories');
    assert.equal(copy.linkedLine({ name: 'Maya', faces: [{}, {}], voices: [], memory: null }), 'Maya — 2 faces');
    assert.equal(copy.linkedLine({ name: 'Sam', faces: [], voices: [], memory: null }), 'Sam — nothing matched yet');
    assert.equal(copy.journalLine({ at: at(7, 17), source: 'voice', subject: 'Ben', kind: 'appeared', uncertain: false }, now), 'Today at 17:00 — Ben: came into view');
    assert.equal(copy.journalLine({ at: at(6, 9, 30), source: 'camera', subject: 'a cat', kind: 'recognised', uncertain: true }, now), 'Yesterday at 09:30 — a cat: might be here (not sure)');
    assert.equal(copy.avatarStatus({ shown: false, lipSync: true }), 'Face hidden.');
    assert.equal(copy.avatarStatus({ shown: true, lipSync: true }), 'Lip movement: working.');
    assert.equal(copy.avatarStatus({ shown: true, lipSync: false }), 'Lip movement: not available, showing a still picture.');
    assert.equal(copy.avatarStatus({ shown: true, lipSync: false, known: false }), "Can't check lip movement right now.");
});

test('settings.html uses the plain wording: no internal names reach the family', () => {
    const html = require('node:fs').readFileSync('settings.html', 'utf8').replace(/<!--[^]*?-->/g, '');
    const text = html.replace(/<script[^]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ');
    for (const jargon of [/Unmute/, /Reverie/, /MuseTalk/i, /\bprofiles?\b/i, /\bjournal\b/i, /container/i, /WebSocket/i, /bounded audio/i, /lip-sync/i, /Nod\.ie may/]) assert.doesNotMatch(text.replace('Nod.ie Settings', '').replace(/Nod\.ie\s+Settings/, ''), jargon);
    assert.match(text, /She keeps a few numbers that describe each face and voice: no photos and no recordings, only on this computer\./, 'says what is stored, and where');
    assert.doesNotMatch(html, /Refresh/, 'there are no Refresh buttons: sections reload when opened');
});

const id = n => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
test('People: a matched face and voice is one row, with ticks and a memory count', () => {
    const faces = [{ id: id(1), name: 'Alex', lastSeen: 5 }, { id: id(2), name: null, lastSeen: 9 }];
    const voices = [{ id: id(3), name: 'Alex', lastSeen: 6 }, { id: id(4), name: 'Sam', lastSeen: 7 }, { id: id(5), name: 'Jo', lastSeen: 8 }];
    const people = [
        { id: id(6), name: 'Sam', faces: [], voices: [id(4)], memory: null },
        { id: id(7), name: 'Alex', faces: [id(1)], voices: [id(3)], memory: { id: 12, name: 'Alex' } },
        { id: id(8), name: 'Gone', faces: [id(9)], voices: [], memory: null }
    ];
    const rows = copy.peopleRows({ people, faces, voices, counts: { [id(7)]: 12, [id(6)]: 4 } });
    assert.deepEqual(rows.map(r => [r.type, r.name, r.face, r.voice]), [
        ['person', 'Alex', true, true], ['person', 'Sam', false, true],
        ['face', null, true, false], ['voice', 'Jo', false, true]
    ], 'people A-Z, then unmatched faces and voices, most recent first; a person whose profiles are gone is left out');
    assert.equal(rows[0].memories, 12);
    assert.equal(rows[1].memories, null, 'a count is only shown for someone linked to a memory');
    assert.equal(rows[0].lastSeen, 6);
    assert.deepEqual(rows[0].faceIds, [id(1)]);
    assert.equal(copy.memoryCount(rows[0]), '12 memories');
    assert.equal(copy.memoryCount({ memories: 1 }), '1 memory');
    assert.equal(copy.memoryCount({ memories: null }), '', 'unknown shows nothing, never "0"');
    assert.equal(copy.memoryCount({ memories: 0 }), '0 memories', 'a real zero from a connected memory is a fact');
    assert.equal(copy.personSummary(rows[0]), 'Alex: face and voice learned, 12 memories');
    assert.equal(copy.personSummary(rows[1]), 'Sam: voice learned, no face yet');
    assert.equal(copy.personSummary(rows[2]), 'Someone new: face only, not matched to anyone yet');
    assert.deepEqual(copy.peopleRows({}), []);
    // Memory offline: no counts at all.
    assert.equal(copy.peopleRows({ people, faces, voices }).find(r => r.name === 'Alex').memories, null);
    assert.equal(copy.peopleRows({ people, faces, voices, counts: { [id(7)]: -1 } }).find(r => r.name === 'Alex').memories, null, 'nonsense counts are ignored');
});

test('People: the switch line says what is on in plain words', () => {
    assert.match(copy.peopleStatus({ faces: { enabled: false }, voices: { enabled: false } }), /^Off\. .*Setting up a face and voice turns this on\.$/);
    assert.match(copy.peopleStatus({ faces: { enabled: true }, voices: { enabled: true } }), /^On\./);
    assert.equal(copy.peopleStatus({ faces: { enabled: true }, voices: { enabled: false } }), 'Faces only. Turn this on to recognise voices too.');
    assert.equal(copy.peopleStatus({ faces: { enabled: false }, voices: { enabled: true } }), 'Voices only. Turn this on to recognise faces too.');
    assert.equal(copy.peopleStatus({}), '', 'nothing before the data has loaded');
});
