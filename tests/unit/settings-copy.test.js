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
        journal: { enabled: true, retentionDays: 7 }, updates: 2, alerts: 1, memory: 1234
    });
    assert.deepEqual(status, { appearance: 'Face on', people: 'On · 3 people', questions: 'Rarely', privacy: 'Log on · a week', memory: '1,234 memories', updates: '2 updates', health: '1 thing to look at', advanced: '2 updates' });
    assert.equal(copy.listStatus({ memory: 1 }).memory, '1 memory');
    assert.equal(copy.listStatus({ memory: null }).memory, "Can't reach", 'memory unreachable');
    assert.equal(copy.listStatus({ faceOn: false }).appearance, 'Hidden');
    assert.equal(copy.listStatus({ people: { enabled: true, count: 1 } }).people, 'On · 1 person');
    assert.equal(copy.listStatus({ people: { enabled: true, count: 0 } }).people, 'On');
    assert.equal(copy.listStatus({ people: { enabled: false, count: 2 } }).people, 'Off');
    assert.equal(copy.listStatus({ journal: { enabled: false, retentionDays: 30 } }).privacy, 'Log off');
    assert.equal(copy.listStatus({ journal: { enabled: true, retentionDays: 0 } }).privacy, 'Log on · until cleared');
    assert.equal(copy.listStatus({ journal: { enabled: true, retentionDays: 30 } }).privacy, 'Log on · a month');
    assert.equal(copy.listStatus({ updates: 1 }).advanced, '1 update');
    assert.equal(copy.listStatus({ alerts: 2 }).advanced, '2 things to look at', 'health shows on Advanced when there are no updates');
    assert.deepEqual(Object.values(copy.listStatus({})), ['', '', '', '', '', '', '', ''], 'nothing is guessed before the data has loaded');
    assert.deepEqual(['off', 'observe', 'low', 'normal', 'high'].map(curiosity => copy.listStatus({ curiosity }).questions), ['Never', 'Test mode', 'Rarely', 'Sometimes', 'Often']);
});

test('updates: one sentence, and only what needs attention is listed', () => {
    const containers = [
        { name: 'unmute', status: 'image-current' }, { name: 'musetalk', status: 'update-recommended' },
        { name: 'ollama', status: 'security-review' }, { name: 'reverie', status: 'unknown' }
    ];
    const summary = copy.updates({ state: 'partial', checkedAt: at(7, 16), containers }, now);
    assert.equal(summary.headline, '2 updates to look at. Last checked today at 16:00.');
    assert.deepEqual(summary.attention.map(item => item.name), ['musetalk', 'ollama']);
    assert.deepEqual(summary.unknown.map(item => item.name), ['reverie']);
    assert.equal(summary.current, 1);
    assert.equal(copy.updatesWaiting({ containers }), 2);
    assert.equal(copy.updatesWaiting(undefined), 0);
    assert.equal(copy.updates({ state: 'checked', checkedAt: at(7, 16), containers: [containers[0]] }, now).headline, 'Everything is up to date. Last checked today at 16:00.');
    assert.equal(copy.updates({ state: 'not-checked', checkedAt: null, containers: [] }, now).headline, 'Not checked yet.');
    assert.equal(copy.updates({ state: 'checked', checkedAt: null, containers: [] }, now).headline, 'Not checked yet.', 'never "checked" and "not yet checked" at once');
    assert.equal(copy.updates({ state: 'scanning', containers: [] }, now).headline, 'Checking for updates…');
    assert.equal(copy.updates({ state: 'unknown', error: 'Docker is not running.', checkedAt: at(7, 16) }, now).headline, "Nodie couldn't check for updates. Docker is not running. Last checked today at 16:00.");
    assert.equal(copy.updateTitle(containers[1]), 'musetalk — update available');
    assert.equal(copy.updateTitle(containers[2]), 'ollama — needs a security check');
    assert.equal(copy.updateTitle(containers[3]), "reverie — couldn't be checked");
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
    assert.equal(copy.peopleStatus({ faces: { enabled: true }, voices: { enabled: false } }), 'On for faces only. Voices are off.');
    assert.equal(copy.peopleStatus({ faces: { enabled: false }, voices: { enabled: true } }), 'On for voices only. Faces are off.');
    assert.equal(copy.peopleStatus({}), '', 'nothing before the data has loaded');
});
