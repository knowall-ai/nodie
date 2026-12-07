/** Settings → People: renaming and forgetting a person, against fake stores. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { renamePerson, forgetPerson, nameOK } = require('../../lib/person-edits');

const id = n => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
const PERSON = id(1), OTHER = id(2), FACE = id(3), VOICE = id(4), OTHER_VOICE = id(5);

/** Stores with the same shape main.js passes: status/edit for faces and voices, read/save/remove for the links. */
function stores() {
    const writes = [];
    const profiles = kind => ({
        list: kind === 'faces' ? [{ id: FACE, name: 'Alex', lastSeen: 1 }] : [{ id: VOICE, name: 'Alex', lastSeen: 1 }, { id: OTHER_VOICE, name: 'Sam', lastSeen: 1 }],
        async status() { return { enabled: true, profiles: this.list.map(p => ({ ...p })) }; },
        async edit(profileId, name) {
            writes.push([kind, profileId, name]);
            const p = this.list.find(x => x.id === profileId); if (!p) throw new Error('gone');
            if (name === null) this.list = this.list.filter(x => x !== p); else p.name = name.trim();
        }
    });
    const faces = profiles('faces'), voices = profiles('voices');
    let links = [{ id: PERSON, name: 'Alex', faces: [FACE], voices: [VOICE], memory: { id: 7, name: 'Alex' } }, { id: OTHER, name: 'Sam', faces: [], voices: [OTHER_VOICE], memory: null }];
    const people = {
        async read() { return { people: links.map(p => ({ ...p, faces: [...p.faces], voices: [...p.voices] })) }; },
        async save(person) { writes.push(['people', person.id, person.name]); const p = links.find(x => x.id === person.id); p.name = person.name; p.memory = person.memory; return { ...p }; },
        async remove(personId) { writes.push(['people-remove', personId]); links = links.filter(p => p.id !== personId); }
    };
    const unlink = async (kind, profileId) => { writes.push(['unlink', kind, profileId]); for (const p of links) p[kind] = p[kind].filter(x => x !== profileId); links = links.filter(p => p.faces.length || p.voices.length); };
    const recorded = [];
    return { faces, voices, people, unlink, record: event => recorded.push(event), writes, recorded, links: () => links };
}

test('rename: face, voice and link all take the new name; the memory link is kept', async () => {
    const s = stores();
    const saved = await renamePerson(s, PERSON, '  Alexandra ');
    assert.equal(saved.name, 'Alexandra');
    assert.deepEqual(saved.memory, { id: 7, name: 'Alex' });
    assert.equal(s.faces.list[0].name, 'Alexandra');
    assert.equal(s.voices.list.find(p => p.id === VOICE).name, 'Alexandra');
    assert.equal(s.voices.list.find(p => p.id === OTHER_VOICE).name, 'Sam', 'nobody else is touched');
    assert.deepEqual(s.recorded, [{ source: 'face', kind: 'name-confirmed', subject: 'Alexandra', uncertain: false }]);
});

test('rename: a bad name or id changes nothing at all', async () => {
    const bad = ['', '   ', 'Al​ex', 'Al‮ex', 'Al\nex', 'x'.repeat(81), null, 42];
    for (const name of bad) {
        const s = stores();
        await assert.rejects(renamePerson(s, PERSON, name), /Invalid name/, JSON.stringify(name));
        assert.deepEqual(s.writes, [], `${JSON.stringify(name)}: no store written`);
    }
    for (const personId of ['nope', null, 7, id(9)]) {
        const s = stores();
        await assert.rejects(renamePerson(s, personId, 'Alexandra'));
        assert.deepEqual(s.writes, [], `${personId}: no store written`);
    }
    assert.equal(nameOK('Zoë-Anne O’Neil'), true);
    assert.equal(nameOK('x'.repeat(80)), true);
});

test('forget: their face and voice are unlinked and deleted, the link removed; others untouched', async () => {
    const s = stores();
    await forgetPerson(s, PERSON);
    assert.deepEqual(s.faces.list, []);
    assert.deepEqual(s.voices.list.map(p => p.id), [OTHER_VOICE]);
    assert.deepEqual(s.links().map(p => p.id), [OTHER]);
    // Each profile is unlinked from every registry before it is deleted.
    assert.deepEqual(s.writes.slice(0, 4), [['unlink', 'faces', FACE], ['faces', FACE, null], ['unlink', 'voices', VOICE], ['voices', VOICE, null]]);
    await assert.rejects(forgetPerson(stores(), 'nope'), /Invalid person/);
    const untouched = stores();
    await assert.rejects(forgetPerson(untouched, id(9)), /has changed/);
    assert.deepEqual(untouched.writes, []);
});
