/**
 * "Can hear money" (lib/lightning.js) follows a person's voice. Anyone holding the TV remote can redo a
 * voice, enrol under the same name (merge or replace), merge voices or link one to a person, so any
 * identity change made away from the desktop that alters a money person's voice samples or voice links
 * turns their money off. Settings → People then says why, and only the desktop can turn it back on.
 *
 * Wraps every identity write (main.js identityChange, which enrolment also runs through).
 * Fails closed: if the "before" state can't be read, every money person is revoked afterwards.
 */
function createMoneyGuard({ people, voices, desktop, log = () => {} }) {
    const snapshot = async () => {
        const [registry, digests] = await Promise.all([people().read(), voices().voiceDigests()]);
        return new Map(registry.people.filter(p => p.money === true).map(p => [p.id, p.voices.map(id => `${id}:${digests[id] || 'gone'}`).sort().join(',')]));
    };
    return async function guarded(operation) {
        if (desktop()) return operation();
        let before = null;
        try { before = await snapshot(); } catch { before = null; }
        if (before && !before.size) return operation();
        try { return await operation(); }
        finally {
            try {
                let changed;
                if (before) {
                    let after;
                    try { after = await snapshot(); } catch { after = null; }
                    changed = [...before].filter(([id, print]) => !after || after.get(id) !== print).map(([id]) => id);
                } else changed = (await people().read()).people.filter(p => p.money === true).map(p => p.id);
                if (changed.length) {
                    const revoked = await people().revokeMoney(changed);
                    if (revoked.length) log('money-revoked', { count: revoked.length });
                }
            } catch { log('money-revoke-failed', {}); }
        }
    };
}
module.exports = { createMoneyGuard };
