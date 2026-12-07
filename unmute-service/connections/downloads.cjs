/** Download progress (Transmission, SABnzbd): read-only. Set up from its private file; no Settings row yet. */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'downloads',
    bridge: {
        server: 'downloads', entry: 'downloads-readonly.cjs', compose: 'compose.downloads.yml',
        tools: () => require('../downloads-core.cjs').DEFINITIONS.map(tool => tool.name),
        prepare: getConfig => require('../prepare-downloads.cjs').downloadsMcpServers(getConfig)
    },
    local: {
        option: 'downloads',
        create: options => require('../../lib/downloads').createDownloadsSkill(options),
        topic: (text, history) => require('../../lib/downloads').requiresDownloads(text, history)
    }
});
