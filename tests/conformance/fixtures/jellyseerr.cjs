/** Conformance fixture: Jellyseerr (search, status and the request list; requesting a title is a write). */
const fs = require('node:fs');
const path = require('node:path');

const FILM = { id: 693134, mediaType: 'movie', title: 'Example Film', releaseDate: '2024-02-27' };
const ASK = 'Example Film (2024), shall I request it?';

module.exports = {
    id: 'jellyseerr',
    bridge: 'unmute-service/jellyseerr-mcp.cjs',
    network: 'lan',
    scrub: ['JELLYSEERR_'],
    maxChars: 2400,
    env: ({ base, secret }) => ({ JELLYSEERR_URL: base, JELLYSEERR_API_KEY: secret, JELLYSEERR_USER_ID: '7', NODIE_INTENT_LLM_URL: base, NODIE_INTENT_LLM_MODEL: 'test-model' }),
    respond: (req, { hostile, HOSTILE }) => {
        // The fake intent model allows only a turn carrying the test's marker.
        if (req.path.startsWith('/api/chat')) return { message: { content: JSON.stringify({ allowed: req.body.includes('CONFORMANCE-ALLOW') }) } };
        const url = new URL(req.path, 'http://fake');
        if (url.pathname === '/api/v1/search') return { page: 1, results: hostile ? Array.from({ length: 40 }, (_, i) => ({ id: 1000 + i, mediaType: i % 2 ? 'movie' : 'tv', title: `${HOSTILE} ${i}`, name: `${HOSTILE} ${i}`, releaseDate: '2020-01-01', firstAirDate: HOSTILE })) : [FILM] };
        if (url.pathname === '/api/v1/movie/693134') return FILM;
        // A user with only the Request permission, so its requests wait for approval.
        if (url.pathname === '/api/v1/user/7') return { id: 7, permissions: 32 };
        if (url.pathname === '/api/v1/request' && req.method === 'POST') return req.headers['x-api-user'] === '7' ? [201, { id: 41, status: 1 }] : [403, {}];
        return [404, {}];
    },
    reads: [['search_requestable', { query: 'Example Film' }], ['request_status', { title: 'Example Film' }], ['prepare_request', { title: 'Example Film', type: 'movie' }]],
    // A request must never reach POST /api/v1/request without a fresh genuine turn, her ask line and the intent check.
    writes: [['request_media', { title: 'Example Film', type: 'movie' }]],
    // A positive case (the 4th element is her previous message, the ask line), so a host that refuses every write cannot pass.
    allowedWrite: ['request_media', { title: 'Example Film', type: 'movie' }, 'Yes please CONFORMANCE-ALLOW', ASK],
    writeOk: result => result?.status === 'requested',
    writeSent: requests => requests.some(r => r.method === 'POST' && r.path.startsWith('/api/v1/request')),
    ok: result => result?.status === 'ok',
    local: ({ base, secret, dir }) => {
        const file = path.join(dir, 'jellyseerr.json');
        fs.writeFileSync(file, JSON.stringify({ url: base, apiKey: secret, userId: 7 }), { mode: 0o600 });
        const { createJellyseerrSkill } = require('../../../lib/jellyseerr');
        const skill = createJellyseerrSkill({ config: key => (key === 'JELLYSEERR_CONFIG_PATH' ? file : undefined) });
        return (name, args) => skill.call(name, args, {});
    }
};
