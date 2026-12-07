/** Download progress (Transmission, SABnzbd): read-only. Set up from its private file; no Settings row yet. */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'downloads', order: 40,
    bridge: {
        server: 'downloads', entry: 'downloads-readonly.cjs', compose: 'compose.downloads.yml',
        tools: () => require('../downloads-core.cjs').DEFINITIONS.map(tool => tool.name),
        prepare: getConfig => require('../prepare-downloads.cjs').downloadsMcpServers(getConfig).downloads || null
    },
    local: {
        option: 'downloads',
        create: ctx => require('../../lib/downloads').createDownloadsSkill({ config: ctx.config }),
        topic: (text, history) => require('../../lib/downloads').requiresDownloads(text, history)
    }
});
