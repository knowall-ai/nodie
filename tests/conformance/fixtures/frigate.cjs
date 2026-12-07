/** Conformance fixture: Frigate door cameras (event history, read-only; counts and times only). */
const fs = require('node:fs');
const path = require('node:path');

const setup = (base, secret) => ({ url: base, token: secret, cameras: [{ camera: 'front_door', place: 'the front door' }], timeZone: 'UTC' });
// Whole hours, so the bridge and the local run report the same times.
const hourAgo = () => (Math.floor(Date.now() / 3600000) - 1) * 3600;

module.exports = {
    id: 'frigate',
    bridge: 'unmute-service/frigate-readonly.cjs',
    network: 'lan',
    scrub: ['FRIGATE_'],
    maxChars: 1500,
    env: ({ base, secret }) => ({ FRIGATE_CONFIG: JSON.stringify(setup(base, secret)) }),
    // Hostile mode puts the hostile text in every field Frigate controls; only id, camera, label and time are ever read.
    respond: (req, { hostile, HOSTILE }) => Array.from({ length: hostile ? 6 : 2 }, (_, i) => ({
        id: `${hourAgo() + i}.000000-ev${i}`, camera: 'front_door', label: 'person', start_time: hourAgo() + i, zones: hostile ? [HOSTILE] : [],
        has_snapshot: true, false_positive: false, ...(hostile ? { sub_label: [HOSTILE, 0.9], data: { description: HOSTILE }, plus_id: HOSTILE } : {})
    })),
    reads: [['door_activity', { period: 'last_24_hours' }]],
    ok: result => result?.status === 'ok' && result.total > 0,
    local: ({ base, secret, dir }) => {
        const file = path.join(dir, 'frigate.json');
        fs.writeFileSync(file, JSON.stringify(setup(base, secret)), { mode: 0o600 });
        const skill = require('../../../lib/frigate').createFrigateSkill({ config: key => ({ FRIGATE_CONFIG_PATH: file })[key] });
        return (name, args) => skill.call(name, args);
    }
};
