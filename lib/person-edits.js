/**
 * Settings → People: rename or forget one person everywhere they are stored — their face
 * profiles, their voice profiles and the person link. Callers run these inside identityChange,
 * so nothing else changes the stores half-way.
 *
 * Everything is checked before the first write: a bad name or id leaves every store as it was.
 */
const uuid = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
// The strictest rule of the stores involved (lib/enrolment.js): the person links refuse format
// characters (U+200B, U+202E…) that the face and voice stores would accept.
const nameOK = name => typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(name);

async function findPerson(people, id) {
    if (!uuid(id)) throw new Error('Invalid person');
    const person = (await people.read()).people.find(p => p.id === id);
    if (!person) throw new Error('That person has changed; look again');
    return person;
}

/**
 * @param {{faces:{status,edit}, voices:{status,edit}, people:{read,save}, record?:Function}} stores
 * @returns the saved person link
 */
async function renamePerson({ faces, voices, people, record = () => {} }, id, name) {
    if (!nameOK(name)) throw new Error('Invalid name');
    const label = name.trim();
    const person = await findPerson(people, id);
    const [f, v] = await Promise.all([faces.status(), voices.status()]);
    const faceIds = person.faces.filter(faceId => f.profiles.some(p => p.id === faceId));
    const voiceIds = person.voices.filter(voiceId => v.profiles.some(p => p.id === voiceId));
    for (const faceId of faceIds) await faces.edit(faceId, label);
    for (const voiceId of voiceIds) await voices.edit(voiceId, label);
    if (faceIds.length || voiceIds.length) record({ source: faceIds.length ? 'face' : 'voice', kind: 'name-confirmed', subject: label, uncertain: false });
    return people.save({ id, name: label, faceId: null, voiceId: null, memory: person.memory }, { faces: (await faces.status()).profiles, voices: (await voices.status()).profiles });
}

/**
 * Forgets the person's faces and voices (unlinking each from every link registry first) and
 * removes the link. Long-term memories are not touched.
 * @param {{faces, voices, people:{read,remove}, unlink:(kind,id)=>Promise}} stores
 */
async function forgetPerson({ faces, voices, people, unlink }, id) {
    const person = await findPerson(people, id);
    const [f, v] = await Promise.all([faces.status(), voices.status()]);
    for (const faceId of person.faces) if (f.profiles.some(p => p.id === faceId)) { await unlink('faces', faceId); await faces.edit(faceId, null); }
    for (const voiceId of person.voices) if (v.profiles.some(p => p.id === voiceId)) { await unlink('voices', voiceId); await voices.edit(voiceId, null); }
    if ((await people.read()).people.some(p => p.id === id)) await people.remove(id);
}

module.exports = { renamePerson, forgetPerson, nameOK };
