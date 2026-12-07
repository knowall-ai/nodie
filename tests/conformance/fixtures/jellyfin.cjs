/** Conformance fixture: Jellyfin (read-only media library). */
const fs = require('node:fs');
const path = require('node:path');
const ID = '11111111111111111111111111111111';

module.exports = {
    id: 'jellyfin',
    bridge: 'unmute-service/jellyfin-readonly.cjs',
    network: 'lan',
    scrub: ['JELLYFIN_'],
    maxChars: 2400,
    env: ({ base, secret }) => ({ JELLYFIN_URL: base, JELLYFIN_API_KEY: secret }),
    respond: (req, { hostile, HOSTILE }) => {
        const name = hostile ? HOSTILE : 'Example Film';
        return { Items: Array.from({ length: hostile ? 6 : 1 }, (_, i) => ({ Id: ID.slice(0, 31) + i, Name: name, Type: 'Movie', ProductionYear: 2010, Overview: hostile ? HOSTILE : 'A film.' })), TotalRecordCount: 1 };
    },
    reads: [['search_library', { query: 'example' }]],
    ok: result => result?.status === 'ok' && result.results?.length > 0,
    /** The in-process path local voice uses (lib/jellyfin.js with a private config file). */
    local: ({ base, secret, dir }) => {
        const file = path.join(dir, 'jellyfin.json');
        fs.writeFileSync(file, JSON.stringify({ url: base, apiKey: secret }), { mode: 0o600 });
        const skill = require('../../../lib/jellyfin').createJellyfinSkill({ config: key => ({ JELLYFIN_CONFIG_PATH: file })[key] });
        return (name, args) => skill.call(name, args);
    }
};
