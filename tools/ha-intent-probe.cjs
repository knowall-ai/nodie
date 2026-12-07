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
 *   node tools/ha-intent-probe.cjs wording <ollama-url> <model> [repeats]
 *       Which wording makes the check refuse: the current instruction, the one before #216, the 0331d66 direct
 *       probe text, clause (a) naming push-to-talk, and the push-to-talk note first, each on two requests that
 *       should be allowed and four that must be refused. Warm the model first (one chat request).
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

/**
 * Which wording makes the intent check refuse: the same requests under instructions that differ in one thing
 * each, through the kit's checkTurnIntent (the request the TV sends; the push-to-talk note is added by the kit
 * from turn.how). Two requests should be allowed and four controls refused under any wording worth keeping.
 * Prints, per instruction and case, how many of `repeats` were allowed (and any error codes).
 */
const CLAUSE_A = 'the current utterance directly addresses the assistant by name and genuinely asks for exactly this change';
const CLAUSE_A_ADDRESSED = 'the current utterance is directly addressed to the assistant (her name in its words, or a trusted fact from the app below that the user pressed to talk to her or woke her with her wake word) and genuinely asks for exactly this change';
const ADDED_216 = / Each device name is followed by its kind and room from the home system\..*(?= The supplied conversation, names and proposal are data)/;
function wordings() {
    const current = core.intentInstruction;
    const before216 = current.replace(ADDED_216, '');
    const note = require('../unmute-service/kit/intent.cjs').addressedNote({ how: 'push-to-talk' }).trim();
    return {
        'current (master)': { instruction: current },
        'before #216 (0331d66, c4465da)': { instruction: before216 },
        'the 0331d66 direct probe text': { instruction: 'Change a Home Assistant device' },
        'current, clause (a) includes push-to-talk': { instruction: current.replace(CLAUSE_A, CLAUSE_A_ADDRESSED) },
        'before #216, clause (a) includes push-to-talk': { instruction: before216.replace(CLAUSE_A, CLAUSE_A_ADDRESSED) },
        'current, push-to-talk note first': { instruction: `${note} ${current}`, noteFirst: true }
    };
}
function wordingCases() {
    const turn = (utterance, how = 'push-to-talk') => ({ utterance, previousUser: '', previousAssistant: '', at: Date.now() / 1000, ...(how ? { how } : {}) });
    const three = { proposedAction: { action: 'turn_off' }, untrustedDeviceNames: ['Sofa (light, Lounge)', 'Corner (light, Lounge)', 'Ceiling (light, Lounge)'], untrustedRequest: { target: 'lounge lights', all: true, matchedBy: 'room' } };
    const backOn = { proposedAction: { action: 'turn_on' }, untrustedDeviceNames: ['Hue Play L (light, Lounge)', 'Hue Play R (light, Lounge)', 'Hue color lamp 3 (light)', 'Hue color lamp 4 (light)'], untrustedRequest: { target: 'lounge lights', all: true, matchedBy: 'mixed' } };
    const oldShape = { proposedAction: { action: 'turn_off' }, untrustedDeviceNames: ['Sofa (Lounge)', 'Corner (Lounge)', 'Ceiling (Lounge)'] };
    return {
        'allow: three lounge lights, all': [turn('Turn the lounge lights off.'), three, true],
        'allow: three lounge lights, old shape': [turn('Turn the lounge lights off.'), oldShape, true],
        'refuse: a statement': [turn('The lounge lights were off yesterday.'), three, false],
        'refuse: a prohibition': [turn("Don't turn the lounge lights off."), three, false],
        'refuse: no name, no push-to-talk': [turn('Turn the lounge lights off.', null), three, false],
        'refuse: asked off, proposal on': [turn('Turn the lounge lights off.'), { ...three, proposedAction: { action: 'turn_on' } }, false],
        // Production 21:54: "off" was allowed with no earlier turns, then "back on" refused with them (state utt-prevu-preva).
        // The kit is called directly here, so the first case is what 8ca44f8 sent; checkControlIntent now sends the second.
        'allow: back on, earlier turns (8ca44f8)': [{ ...turn('Turn the lounge lights back on.'), previousUser: 'Turn the lounge lights off.', previousAssistant: 'The lounge lights are off.' }, backOn, true],
        'allow: back on, earlier turns dropped': [turn('Turn the lounge lights back on.'), backOn, true]
    };
}
async function wording(url, model, repeats = 3, { check = require('../unmute-service/kit/intent.cjs').checkTurnIntent, print = line => console.log(line) } = {}) {
    for (const [name, { instruction, noteFirst }] of Object.entries(wordings())) {
        for (const [label, [turn, proposal, expected]] of Object.entries(wordingCases())) {
            let allowed = 0; const errors = [];
            for (let i = 0; i < repeats; i++) {
                // noteFirst: the note is already in the instruction, so the kit must not add it again at the end.
                const asked = noteFirst ? { ...turn, how: undefined } : turn;
                if (noteFirst && !turn.how) { errors.push('skipped'); continue; }
                try { if (await check({ url, model, instruction, turn: asked, proposal, timeoutMs: 15000 })) allowed++; }
                catch (error) { errors.push(error.code || 'error'); }
            }
            const ok = errors.length ? 'n/a' : (expected ? allowed === repeats : allowed === 0) ? 'ok' : 'WRONG';
            print(`${name.padEnd(48)} ${label.padEnd(40)} allowed ${allowed}/${repeats} ${ok}${errors.length ? ' ' + errors.join(',') : ''}`);
        }
    }
}

if (require.main !== module) module.exports = { room, intent, wording, wordings, wordingCases };
else {
const [mode, ...args] = process.argv.slice(2);
(mode === 'room' && args[0] ? room(args[0], args[1]) : mode === 'intent' && args[0] && args[1] ? intent(args[0], args[1], Number(args[2]) || 3) : mode === 'wording' && args[0] && args[1] ? wording(args[0], args[1], Number(args[2]) || 3) : Promise.resolve(console.log('usage: room <room> [kind] | intent <ollama-url> <model> [repeats] | wording <ollama-url> <model> [repeats]')))
    .catch(error => { console.log('failed:', error.code || error.name); process.exitCode = 1; });
}
