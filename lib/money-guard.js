/**
 * "Can hear money" (lib/lightning.js) follows a person's voice. Anyone holding the TV remote can redo a
 * voice, enrol under the same name (merge or replace), merge voices or link one to a person, so any
 * identity change made away from the desktop that alters a money person's voice samples or voice links
 * turns their money off. Settings → People then says why, and only the desktop can turn it back on.
 *
 * Voice profiles are shared by every retained person registry (one per memory connection, plus the
 * legacy file: lib/person-link-registries.js), so every one of them is checked, not only the current one.
 *
 * Wraps every identity write (main.js identityChange, which enrolment also runs through).
 * Fails closed: if the registries can't be listed the change is refused; if a registry's "before" state
 * can't be read, every money person in it is revoked afterwards.
 * registries(): the PersonRegistry instances to check (the current one included).
 */
function createMoneyGuard({ registries, voices, desktop, log = () => {} }) {
    const moneyPeople = async registry => (await registry.read()).people.filter(p => p.money === true);
    const prints = async (registry, digests) => new Map((await moneyPeople(registry)).map(p => [p.id, p.voices.map(id => `${id}:${digests[id] || 'gone'}`).sort().join(',')]));
    return async function guarded(operation) {
        if (desktop()) return operation();
        // Which registries hold money permissions must be known before a voice may change; otherwise refuse.
        let list;
        try { list = await registries(); } catch { log('money-guard-unavailable', {}); throw Error('People links could not be checked; try again'); }
        let digests = null;
        try { digests = await voices().voiceDigests(); } catch { digests = null; }
        const before = await Promise.all(list.map(async registry => { try { return digests ? await prints(registry, digests) : null; } catch { return null; } }));
        if (digests && before.every(b => b && !b.size)) return operation();
        try { return await operation(); }
        finally {
            let after = null;
            try { after = await voices().voiceDigests(); } catch { after = null; }
            let count = 0;
            for (const [i, registry] of list.entries()) {
                try {
                    let changed;
                    if (before[i] && after) {
                        const now = await prints(registry, after);
                        changed = [...before[i]].filter(([id, print]) => now.get(id) !== print).map(([id]) => id);
                    } else changed = (await moneyPeople(registry)).map(p => p.id);
                    if (changed.length) count += (await registry.revokeMoney(changed)).length;
                } catch { log('money-revoke-failed', {}); }
            }
            if (count) log('money-revoked', { count });
        }
    };
}
module.exports = { createMoneyGuard };
