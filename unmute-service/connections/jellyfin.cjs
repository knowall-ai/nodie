/** Jellyfin library: read-only search, details and what is new. */
const { defineConnection, httpAddress, probe, defaultFetch, fail, passes, statusCode } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'jellyfin', order: 30, name: 'Jellyfin library', description: 'Lets Nodie find films, programmes and music in your library.', doc: 'README.md',
    fields: [
        { key: 'url', kind: 'address', label: 'Address', placeholder: 'http://jellyfin.local:8096', required: true },
        { key: 'apiKey', kind: 'secret', label: 'API key', help: 'In Jellyfin: Dashboard → API Keys.', required: true },
        { key: 'userId', kind: 'text', label: 'User ID (optional)', help: 'Whose watch history to use. Leave blank for the whole library.' }
    ],
    status: { probe: 'tool', localFile: ctx => ctx.getConfig('JELLYFIN_CONFIG_PATH'), validate: data => require('../jellyfin-core.cjs').validConfig(data) },
    bridge: {
        server: 'jellyfin', entry: 'jellyfin-readonly.cjs', compose: 'compose.jellyfin.yml',
        tools: () => require('../jellyfin-core.cjs').DEFINITIONS.map(tool => tool.name),
        prepare: getConfig => require('../prepare-jellyfin.cjs').jellyfinMcpServers(getConfig).jellyfin || null,
        serverEntry: (config, host, options) => require('../prepare-jellyfin.cjs').jellyfinServerEntry(config, host, options)
    },
    local: {
        option: 'jellyfin',
        // A connection saved in Settings is used before the private setup file.
        create: ctx => require('../../lib/jellyfin').createJellyfinSkill({ config: ctx.config, saved: () => ctx.saved('jellyfin') }),
        topic: (text, history) => require('../../lib/jellyfin').requiresMedia(text, history)
    },
    settings: {
        normalise: input => passes(() => ({ ...require('../jellyfin-core.cjs').validConfig({ url: httpAddress(input.url), apiKey: String(input.apiKey || '').trim(), userId: String(input.userId || '').trim() }) })),
        async test(config, { fetchImpl = defaultFetch() } = {}) {
            const response = await probe(fetchImpl, config.url + '/System/Info', { headers: { Accept: 'application/json', Authorization: `MediaBrowser Client="Nodie", Device="Nodie", DeviceId="nodie-voice", Version="1.1.0", Token="${config.apiKey}"` } });
            if (!response.ok) fail(statusCode(response));
        }
    }
});
