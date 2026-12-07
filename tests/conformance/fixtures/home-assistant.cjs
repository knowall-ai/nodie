/** Conformance fixture: Home Assistant (reads, device control and music, which are writes). */
const fs = require('node:fs');
const path = require('node:path');

const at = '2026-01-01T00:00:00Z';
// The plug follows a sent change, so the positive write case can be confirmed.
let coffee = 'off';
const states = (hostile, HOSTILE) => [
    { entity_id: 'light.kitchen', state: 'on', attributes: { friendly_name: 'Kitchen light' }, last_changed: at },
    { entity_id: 'switch.coffee', state: coffee, attributes: { friendly_name: 'Coffee plug' }, last_changed: at },
    { entity_id: 'media_player.kitchen', state: 'idle', attributes: { friendly_name: 'Kitchen speaker', volume_level: 0.2 }, last_changed: at },
    // Hostile mode: many lights whose names and states carry injection text, markup and bidi characters.
    ...(hostile ? Array.from({ length: 60 }, (_, i) => ({ entity_id: `light.hostile_${i}`, state: HOSTILE, attributes: { friendly_name: `${HOSTILE} ${i}`, effect: HOSTILE }, last_changed: at })) : [])
];

module.exports = {
    id: 'homeassistant',
    bridge: 'unmute-service/home-assistant-mcp.cjs',
    network: 'lan',
    scrub: ['HA_'],
    maxChars: 4000,
    env: ({ base, secret }) => ({ HA_URL: base, HA_TOKEN: secret, HA_MUSIC: JSON.stringify({ players: ['media_player.*'] }), HA_INTENT_LLM_URL: base, HA_INTENT_LLM_MODEL: 'test-model' }),
    respond: (req, { hostile, HOSTILE }) => {
        // The fake intent model allows only a turn carrying the test's marker.
        if (req.path.startsWith('/api/chat')) return { message: { content: JSON.stringify({ allowed: req.body.includes('CONFORMANCE-ALLOW') }) } };
        if (req.path === '/api/states') return states(hostile, HOSTILE);
        if (req.path.startsWith('/api/states/')) return states(false, HOSTILE).find(e => e.entity_id === decodeURIComponent(req.path.slice('/api/states/'.length))) || [404, {}];
        if (req.path === '/api/services/switch/turn_on' && req.method === 'POST') { coffee = 'on'; return []; }
        if (req.path === '/api/template') return '[]';
        if (req.path.startsWith('/api/services/')) return [];
        return [404, {}];
    },
    reads: [['get_home_status', { domain: 'light' }]],
    // Writes must never reach /api/services without a fresh genuine turn that passes the intent check.
    writes: [['control_home_device', { action: 'turn_on', target: 'coffee plug' }], ['play_music', { query: 'jazz', player: 'kitchen speaker' }], ['control_music', { action: 'pause', player: 'kitchen speaker' }]],
    // A positive case, so a host that refuses every write cannot pass.
    allowedWrite: ['control_home_device', { action: 'turn_on', target: 'coffee plug' }, 'Nodie, turn on the coffee plug CONFORMANCE-ALLOW'],
    writeOk: result => result?.status === 'confirmed',
    writeSent: requests => requests.some(r => r.method === 'POST' && r.path.startsWith('/api/services/')),
    ok: result => result?.status === 'ok',
    local: ({ base, secret, dir }) => {
        const file = path.join(dir, 'home-assistant.json');
        fs.writeFileSync(file, JSON.stringify({ url: base, token: secret, music: { players: ['media_player.*'] } }), { mode: 0o600 });
        const { HomeAssistantSkill } = require('../../../lib/home-assistant-skill');
        const skill = new HomeAssistantSkill({ file });
        return async (name, args) => JSON.parse(await skill.call(name, args, { utterance: '', history: [] }));
    }
};
