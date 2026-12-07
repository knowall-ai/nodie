#!/usr/bin/env node
/**
 * Read-only probe for "every lights request is refused" (Home Assistant fast path and intent check).
 * Prints counts and decisions only: no device names, rooms, utterances or tokens.
 *
 *   node tools/ha-intent-probe.cjs room <room> [kind]
 *       What Home Assistant resolves "<room> lights" to, through the real control() path with an intent
 *       check that always refuses, so nothing is ever sent: lights in the room, how many are unavailable,
 *       groups, exact-name matches, and how many devices the intent check would be shown.
 *
 *   node tools/ha-intent-probe.cjs intent <ollama-url> <model> [repeats]
 *       The real intent check (checkControlIntent → checkTurnIntent, the request the TV sends) for
 *       "Turn the lounge lights off." from a push-to-talk turn, with synthetic device labels, in variants
 *       that differ in one thing each. Prints allowed / refused / an error code per variant. Only the model
 *       server is called.
 *
 * Reads the Home Assistant setup from the usual private file (~/.config/nodie/home-assistant.json).
 */
const core = require('../unmute-service/home-assistant.cjs');
const { DEFAULT_CONFIG } = require('../lib/home-assistant-skill');

async function room(area, kind = 'lights', { ha: given, print = value => console.log(JSON.stringify(value)) } = {}) {
    let ha = given;
    if (!ha) {
        const config = core.loadHomeAssistantConfig(DEFAULT_CONFIG);
        if (!config) { console.log('home-assistant: not configured'); return; }
        ha = new core.HomeAssistant({ ...config });
    }
    const entities = await ha.discover({ fresh: true });
    const inRoom = ha.match(entities, { area });
    const lights = inRoom.filter(e => e.domain === 'light');
    const target = `${area} ${kind}`;
    let shown = null;
    // authorize always refuses: control() resolves the devices, builds the proposal and returns before sending anything.
    const result = await ha.control({ action: 'turn_off', target, all: true }, { authorize: async proposal => { shown = proposal; return false; } });
    return print({
        roomEntities: inRoom.length,
        roomLights: lights.length,
        roomLightsUnavailable: lights.filter(e => ['unavailable', 'unknown'].includes(e.state)).length,
        roomLightGroups: lights.filter(e => Array.isArray(e.attributes?.entity_id)).length,
        roomLightGroupMembers: lights.filter(e => Array.isArray(e.attributes?.entity_id)).map(e => e.attributes.entity_id.length),
        targetMatches: ha.match(entities, { target }).length,
        withAreaAndKind: ha.match(entities, { target: kind, area }).length,
        controlStatus: result.status,
        devicesShownToIntentCheck: shown ? shown.devices.length : 0,
        kindsShown: shown ? [...new Set(shown.devices.map(d => String(d).match(/\(([^,)]+)/)?.[1] || ''))].length : 0,
        // How the devices were found (room, name, mixed) and how many of those shown have a room in Home Assistant.
        matchedBy: shown?.requested?.matchedBy || null,
        shownWithRoom: shown ? shown.devices.filter(d => /\([^)]*,[^)]*\)$/.test(String(d))).length : 0
    });
}

async function intent(url, model, repeats = 3) {
    const utterance = 'Turn the lounge lights off.';
    const push = { utterance, previousUser: '', previousAssistant: '', at: Date.now() / 1000, how: 'push-to-talk' };
    const earlier = { ...push, previousUser: 'Turn the lounge lights on.', previousAssistant: "I couldn't check that change, so nothing was changed." };
    const one = ['Light (light, Lounge)'], group = ['Lounge Lights (light, Lounge)'], three = ['Sofa (light, Lounge)', 'Corner (light, Lounge)', 'Ceiling (light, Lounge)'];
    const request = (all, matchedBy = 'room') => ({ target: 'lounge lights', all, matchedBy });
    // The TV's shape since #218: one device found by name, as a roomless light or a light in a room with another name.
    const roomless = ['Lounge Lamp (light)'], elsewhere = ['Lounge Lamp (light, Living Room)'];
    const variants = {
        'as-deployed: earlier turns, one device, all': [earlier, { action: 'turn_off', devices: one, requested: request(true) }],
        'no earlier turns, one device, all': [push, { action: 'turn_off', devices: one, requested: request(true) }],
        'earlier turns, one device, not all': [earlier, { action: 'turn_off', devices: one, requested: request(false) }],
        'no earlier turns, one device, not all': [push, { action: 'turn_off', devices: one, requested: request(false) }],
        'no earlier turns, group, all': [push, { action: 'turn_off', devices: group, requested: request(true) }],
        'no earlier turns, three devices, all': [push, { action: 'turn_off', devices: three, requested: request(true) }],
        'earlier turns, three devices, all': [earlier, { action: 'turn_off', devices: three, requested: request(true) }],
        'old shape: no kinds, no request': [push, { action: 'turn_off', devices: ['Light (Lounge)'] }],
        'production: roomless, name, all': [push, { action: 'turn_off', devices: roomless, requested: request(true, 'name') }],
        'production: roomless, name, all, earlier turns': [earlier, { action: 'turn_off', devices: roomless, requested: request(true, 'name') }],
        'production: roomless, name, not all': [push, { action: 'turn_off', devices: roomless, requested: request(false, 'name') }],
        'production: other room, mixed, all': [push, { action: 'turn_off', devices: elsewhere, requested: request(true, 'mixed') }],
        'production: other room, mixed, all, earlier': [earlier, { action: 'turn_off', devices: elsewhere, requested: request(true, 'mixed') }]
    };
    for (const [name, [turn, proposal]] of Object.entries(variants)) {
        const outcomes = [];
        for (let i = 0; i < repeats; i++) {
            const started = Date.now();
            try { outcomes.push(`${(await core.checkControlIntent({ url, model, turn: { ...turn, at: Date.now() / 1000 }, proposal })) ? 'allowed' : 'refused'}:${Date.now() - started}ms`); }
            catch (error) { outcomes.push(`${error.code || 'error'}:${Date.now() - started}ms`); }
        }
        console.log(`${name.padEnd(46)} ${outcomes.join(' ')}`);
    }
}

if (require.main !== module) module.exports = { room, intent };
else {
const [mode, ...args] = process.argv.slice(2);
(mode === 'room' && args[0] ? room(args[0], args[1]) : mode === 'intent' && args[0] && args[1] ? intent(args[0], args[1], Number(args[2]) || 3) : Promise.resolve(console.log('usage: room <room> [kind] | intent <ollama-url> <model> [repeats]')))
    .catch(error => { console.log('failed:', error.code || error.name); process.exitCode = 1; });
}
