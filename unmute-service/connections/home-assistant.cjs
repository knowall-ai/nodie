/** Home Assistant: home status, and device and music control behind the turn-intent check. */
const path = require('node:path');
const { defineConnection, httpAddress, probe, defaultFetch, fail, pick, passes, statusCode, CONFIG_DIR } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'home-assistant', name: 'Home Assistant', description: 'Lets Nodie check and switch your lights and devices.', doc: 'docs/HOME-ASSISTANT.adoc',
    fields: [
        { key: 'url', kind: 'address', label: 'Address', placeholder: 'http://homeassistant.local:8123', required: true },
        { key: 'token', kind: 'secret', label: 'Long-lived access token', help: 'In Home Assistant: your profile → Security → Long-lived access tokens.', required: true }
    ],
    status: { probe: 'tool', localFile: ctx => ctx.homeAssistantFile, validate: data => require('../home-assistant.cjs').validateConfig(data) },
    bridge: {
        server: 'homeassistant', entry: 'home-assistant-mcp.cjs', compose: 'compose.home-assistant.yml',
        tools: () => require('../home-assistant.cjs').definitions.map(tool => tool.name),
        prepare: () => { const entry = require('../prepare-home-assistant.cjs').homeAssistantMcpServer(); return entry ? { homeassistant: entry } : {}; },
        serverEntry: (config, host, options) => require('../prepare-home-assistant.cjs').homeAssistantServerEntry(config, host, options)
    },
    // Offered on every turn: the skill lists no tools until it is set up.
    local: { option: 'homeAssistant', create: ({ logger }) => new (require('../../lib/home-assistant-skill').HomeAssistantSkill)({ logger }) },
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
