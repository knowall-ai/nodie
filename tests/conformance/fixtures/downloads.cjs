/** Conformance fixture: download progress (Radarr queue, read-only). */
const fs = require('node:fs');
const path = require('node:path');

module.exports = {
    id: 'downloads',
    bridge: 'unmute-service/downloads-readonly.cjs',
    network: 'lan',
    scrub: ['DOWNLOADS_'],
    maxChars: 2000,
    env: ({ base, secret }) => ({ DOWNLOADS_CONFIG: JSON.stringify({ radarr: { url: base, apiKey: secret } }) }),
    respond: (req, { hostile, HOSTILE }) => ({ records: Array.from({ length: hostile ? 8 : 1 }, () => ({ movie: { title: hostile ? HOSTILE : 'Example Film', year: 2010 }, title: hostile ? HOSTILE : 'release', size: 100, sizeleft: 40, status: 'downloading', timeleft: '00:20:00' })) }),
    reads: [['download_progress', {}]],
    ok: result => result?.status === 'ok' && result.results?.length > 0,
    local: ({ base, secret, dir }) => {
        const file = path.join(dir, 'downloads.json');
        fs.writeFileSync(file, JSON.stringify({ radarr: { url: base, apiKey: secret } }), { mode: 0o600 });
        const skill = require('../../../lib/downloads').createDownloadsSkill({ config: key => ({ DOWNLOADS_CONFIG_PATH: file })[key] });
        return (name, args) => skill.call(name, args);
    }
};
