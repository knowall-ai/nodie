/** Home Assistant: home status, and device and music control behind the turn-intent check. */
const path = require('node:path');
const { defineConnection, httpAddress, probe, defaultFetch, fail, pick, passes, statusCode, CONFIG_DIR } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'home-assistant', order: 50, name: 'Home Assistant', description: 'Lets Nodie check and switch your lights and devices.', doc: 'docs/HOME-ASSISTANT.adoc',
    fields: [
        { key: 'url', kind: 'address', label: 'Address', placeholder: 'http://homeassistant.local:8123', required: true },
        { key: 'token', kind: 'secret', label: 'Long-lived access token', help: 'In Home Assistant: your profile → Security → Long-lived access tokens.', required: true }
    ],
    // intentModel: its changes go through the intent check model, so Settings flags a model server it would refuse.
    status: { probe: 'tool', intentModel: true, localFile: ctx => path.join(ctx.configDir, 'home-assistant.json'), validate: data => require('../home-assistant.cjs').validateConfig(data) },
    bridge: {
        server: 'homeassistant', entry: 'home-assistant-mcp.cjs', compose: 'compose.home-assistant.yml',
        tools: () => require('../home-assistant.cjs').definitions.map(tool => tool.name),
        prepare: getConfig => require('../prepare-home-assistant.cjs').homeAssistantMcpServer({ getConfig }) || null,
        serverEntry: (config, host, options) => require('../prepare-home-assistant.cjs').homeAssistantServerEntry(config, host, options)
    },
    local: {
        option: 'homeAssistant',
        // Offered on every turn: the skill lists no tools until it is set up. A connection saved in
        // Settings is used before the private setup file; the intent model follows the AI switch.
        create: ctx => new (require('../../lib/home-assistant-skill').HomeAssistantSkill)({
            logger: ctx.logger, allowRemote: ctx.allowRemote, allowRemoteModel: ctx.allowRemoteAi,
            // Home Assistant's own matcher for addressed requests (lib/home-assist.js): on unless HA_ASSIST=0; locks only with HA_ASSIST_LOCKS=1.
            assistEnabled: () => String(ctx.getConfig?.('HA_ASSIST', '1') ?? '1') !== '0', assistLocks: () => String(ctx.getConfig?.('HA_ASSIST_LOCKS', '0') ?? '0') === '1',
            load: file => ctx.saved('home-assistant') || require('../home-assistant.cjs').loadHomeAssistantConfig(file)
        }),
        // A home-control request is planned with thinking first (lib/thinking.js), as before manifests.
        deep: topic => require('../../lib/thinking').HOME_TOPIC.test(topic),
        // Settings changed it: read the setup again on the next turn.
        refresh: skill => { skill.ha = null; skill.warned = false; }
    },
    settings: {
        setupFile: path.join(CONFIG_DIR, 'home-assistant.json'),
        // Settings with no field in the form (exclude list, music players) come from the setup file.
        extras: data => pick(data, ['exclude', 'music']),
        normalise: (input, extras = {}) => passes(() => require('../home-assistant.cjs').validateConfig({ ...extras, url: httpAddress(input.url), token: String(input.token || '').trim() })),
        async test(config, { fetchImpl = defaultFetch() } = {}) {
            const response = await probe(fetchImpl, config.url + '/api/', { headers: { Authorization: `Bearer ${config.token}`, Accept: 'application/json' } });
            if (!response.ok) fail(statusCode(response));
        }
    }
});
