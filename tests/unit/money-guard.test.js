/**
 * "Can hear money" follows a voice, so any change to a money person's voice samples or voice links made
 * away from the desktop turns it off (lib/money-guard.js). Each path that changes voice samples or links
 * runs here exactly as main.js and lib/enrolment.js run it: through the guarded identity queue.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createMoneyGuard } = require('../../lib/money-guard');
const { SpeakerStore } = require('../../lib/speaker-recognition');
const { PersonRegistry } = require('../../lib/person-registry');
const { Enrolment } = require('../../lib/enrolment');
const { FaceStore } = require('../../lib/face-recognition');
const copy = require('../../modules/settings-copy');
const lightning = require('../../lib/lightning');

const vv = i => { const v = Array(512).fill(0); v[i] = 1; return v; };
const near = (i, j) => { const v = vv(i); v[j] = 0.1; const n = Math.hypot(...v); return v.map(x => x / n); };

async function setup(t, { desktop = false } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nodie-money-guard-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const voices = new SpeakerStore(path.join(dir, 'speakers.json')), people = new PersonRegistry(path.join(dir, 'people.json'));
    const faces = new FaceStore(path.join(dir, 'faces.json'));
    const owner = await voices.enrol([vv(0)], 'Sam'), guest = await voices.enrol([vv(9)], 'Guest'), other = await voices.enrol([vv(20)], 'Alex');
    const profiles = async () => ({ faces: [], voices: (await voices.status()).profiles });
    const sam = await people.save({ id: null, name: 'Sam', faceId: null, voiceId: owner.id, memory: null }, await profiles());
    const alex = await people.save({ id: null, name: 'Alex', faceId: null, voiceId: other.id, memory: null }, await profiles());
    await people.setMoney(sam.id, true);
    const state = { desktop, logged: [] };
    const { retainedRegistries } = require('../../lib/person-link-registries');
    const guard = createMoneyGuard({ registries: () => retainedRegistries(path.join(dir, 'links'), path.join(dir, 'legacy.json'), people), voices: () => voices, desktop: () => state.desktop, log: (code, fields) => state.logged.push([code, fields]) });
    let queue = Promise.resolve();
    const identityChange = operation => { const result = queue.then(() => guard(operation)); queue = result.catch(() => {}); return result; };
    const samNow = async () => (await people.read()).people.find(p => p.id === sam.id);
    return { dir, voices, people, faces, owner, guest, other, sam, alex, state, identityChange, profiles, samNow };
}
const revoked = async (rig, label) => {
    const p = await rig.samNow();
    assert.equal(p.money, undefined, `${label}: money is off`);
    assert.equal(p.moneyRevoked, true, `${label}: the People entry says why`);
    assert.deepEqual(rig.state.logged, [['money-revoked', { count: 1 }]], `${label}: one fixed code, no names`);
    assert.equal((await lightning.mayHear({ recognised: true, voices: p.voices }, () => rig.people.read())).allowed, false, `${label}: the gate now refuses`);
};

test('redo voice (Settings → People) on the TV turns money off', async t => {
    const rig = await setup(t);
    await rig.identityChange(() => rig.voices.redo([rig.owner.id], [vv(9)]));
    await revoked(rig, 'redo');
});

test('redo voice through the enrolment guide on the TV turns money off', async t => {
    const rig = await setup(t);
    const enrolment = new Enrolment({ faceStore: rig.faces, speakerStore: rig.voices, people: rig.people, serial: rig.identityChange, analyseFace: async () => null, diarize: async () => null });
    // The guide's final write (lib/enrolment.js redo) is a store.redo under serial; run that step as it does.
    await enrolment.serial(async () => rig.voices.redo((await rig.samNow()).voices, [vv(9)]));
    await revoked(rig, 'enrolment redo');
});

test('"Set up face and voice" under the same name: merge and replace both turn money off', async t => {
    for (const replace of [false, true]) {
        await t.test(replace ? 'replace' : 'merge', async t => {
            const rig = await setup(t);
            await rig.identityChange(() => rig.voices.enrol([replace ? vv(9) : near(0, 9)], 'Sam', { replace }));
            await revoked(rig, replace ? 'replace' : 'merge');
        });
    }
});

test('merging another voice into theirs turns money off', async t => {
    const rig = await setup(t);
    await rig.identityChange(async () => { await rig.people.unlink('voices', rig.guest.id); return rig.voices.merge(rig.guest.id, rig.owner.id); });
    await revoked(rig, 'speaker-merge');
});

test('linking another voice to them (person-save) turns money off', async t => {
    const rig = await setup(t);
    const extra = await rig.voices.enrol([vv(30)], 'Sam two');
    await rig.identityChange(async () => rig.people.save({ id: rig.sam.id, name: 'Sam', faceId: null, voiceId: extra.id, memory: null }, await rig.profiles()));
    await revoked(rig, 'link');
});

test('separating or renaming their voice (unlink, speaker-edit) turns money off', async t => {
    for (const [label, op] of [
        ['unlink', rig => rig.people.unlink('voices', rig.owner.id)],
        ['speaker-edit', async rig => { await rig.people.unlink('voices', rig.owner.id); await rig.voices.edit(rig.owner.id, 'Someone'); }]
    ]) {
        await t.test(label, async t => {
            const rig = await setup(t);
            // Keep the record (it also has a face) so the revocation note has somewhere to live.
            const data = JSON.parse(fs.readFileSync(path.join(rig.dir, 'people.json'), 'utf8'));
            data.people.find(p => p.id === rig.sam.id).faces = ['ffffffff-ffff-4fff-8fff-ffffffffffff'];
            fs.writeFileSync(path.join(rig.dir, 'people.json'), JSON.stringify(data));
            await rig.identityChange(() => op(rig));
            await revoked(rig, label);
        });
    }
});

test('removing the person record (person-remove) leaves nobody with money, and relinking starts with it off', async t => {
    const rig = await setup(t);
    await rig.identityChange(() => rig.people.remove(rig.sam.id));
    await rig.identityChange(async () => rig.people.save({ id: null, name: 'Sam', faceId: null, voiceId: rig.guest.id, memory: null }, await rig.profiles()));
    assert.ok((await rig.people.read()).people.every(p => p.money !== true));
    assert.equal((await lightning.mayHear({ recognised: true, voices: [rig.guest.id] }, () => rig.people.read())).allowed, false);
});

test('on the desktop the same changes keep money; changes to someone else\'s voice never touch it', async t => {
    const rig = await setup(t, { desktop: true });
    await rig.identityChange(() => rig.voices.redo([rig.owner.id], [vv(1)]));
    assert.equal((await rig.samNow()).money, true, 'desktop redo keeps it');
    rig.state.desktop = false;
    await rig.identityChange(() => rig.voices.redo([rig.other.id], [vv(21)]));
    await rig.identityChange(() => rig.voices.enrol([vv(40)], 'Visitor'));
    await rig.identityChange(() => rig.voices.edit(rig.guest.id, 'Visitor two'));
    assert.equal((await rig.samNow()).money, true, 'other people\'s voices leave it on');
    assert.deepEqual(rig.state.logged, []);
});

test('a failed change still revokes, and an unreadable "before" fails closed', async t => {
    const rig = await setup(t);
    await assert.rejects(rig.identityChange(async () => { await rig.voices.redo([rig.owner.id], [vv(9)]); throw Error('later step failed'); }), /later step/);
    await revoked(rig, 'failed change');
    const again = await setup(t);
    const digests = again.voices.voiceDigests.bind(again.voices); let calls = 0;
    again.voices.voiceDigests = async () => { if (calls++ === 0) throw Error('unreadable'); return digests(); };
    await again.identityChange(async () => {});
    await revoked(again, 'unreadable before');
});

test('every retained person registry is checked: an older memory connection\'s money person is revoked too', async t => {
    const rig = await setup(t);
    // A registry from another memory connection, linking the same voice profile, with money on.
    fs.mkdirSync(path.join(rig.dir, 'links'));
    const other = new PersonRegistry(path.join(rig.dir, 'links', 'ab'.repeat(32) + '.json'));
    const sam = await other.save({ id: null, name: 'Sam', faceId: null, voiceId: rig.owner.id, memory: null }, await rig.profiles());
    await other.setMoney(sam.id, true);
    await rig.identityChange(async () => { await rig.people.unlink('voices', rig.guest.id); return rig.voices.merge(rig.guest.id, rig.owner.id); });
    const kept = (await other.read()).people[0];
    assert.equal(kept.money, undefined); assert.equal(kept.moneyRevoked, true);
    assert.deepEqual(rig.state.logged, [['money-revoked', { count: 2 }]]);
});

test('if the registries cannot be listed, the voice change is refused (nothing changes)', async t => {
    const rig = await setup(t);
    fs.writeFileSync(path.join(rig.dir, 'links'), 'not a folder');   // readdir fails with ENOTDIR
    let ran = false;
    await assert.rejects(rig.identityChange(async () => { ran = true; return rig.voices.redo([rig.owner.id], [vv(9)]); }), /could not be checked/);
    assert.equal(ran, false);
    assert.equal((await rig.samNow()).money, true);
});

test('turning it back on (desktop) clears the note; People shows the note until then', async t => {
    const rig = await setup(t);
    await rig.identityChange(() => rig.voices.redo([rig.owner.id], [vv(9)]));
    const registry = await rig.people.read(), status = await rig.voices.status();
    const row = copy.peopleRows({ people: registry.people, faces: [], voices: status.profiles }).find(r => r.id === rig.sam.id);
    assert.equal(row.money, false); assert.equal(row.moneyRevoked, true);
    assert.match(copy.personSummary(row), /Can hear money was turned off because the voice changed; turn it back on from the PC/);
    await rig.people.setMoney(rig.sam.id, true);
    const after = await rig.samNow();
    assert.equal(after.money, true); assert.equal(after.moneyRevoked, undefined);
    const data = JSON.parse(fs.readFileSync(path.join(rig.dir, 'people.json'), 'utf8'));
    data.people[0].moneyRevoked = 'yes'; fs.writeFileSync(path.join(rig.dir, 'people.json'), JSON.stringify(data));
    await assert.rejects(rig.people.read(), /Invalid person links/);
});
