/** Frigate door cameras: announcements (Electron app) and read-only door history (both voice modes). */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'frigate', order: 106, name: 'Door cameras (Frigate)', description: 'Lets Nodie tell you when someone is at the door, with a picture, and say who has called.', doc: 'docs/FRIGATE.adoc',
    // Lists and several cameras live in the setup file; Settings shows the row and its status.
    fields: require('../frigate-core.cjs').FIELDS.map(field => ({ ...field })),
    status: {
        probe: 'tool',
        localFile: ctx => ctx.getConfig('FRIGATE_CONFIG_PATH') || require('node:path').join(ctx.configDir, 'frigate.json'),
        validate: data => require('../frigate-core.cjs').validConfig(data)
    },
    bridge: {
        server: 'frigate', entry: 'frigate-readonly.cjs', compose: 'compose.frigate.yml',
        tools: () => require('../frigate-core.cjs').DEFINITIONS.map(tool => tool.name),
        prepare: getConfig => require('../prepare-frigate.cjs').frigateMcpServer(getConfig)
    },
    local: {
        option: 'frigate',
        create: ctx => require('../../lib/frigate').createFrigateSkill({ config: ctx.getConfig, allowRemote: ctx.allowRemote }),
        topic: (text, history) => require('../../lib/frigate').requiresDoor(text, history)
    }
});
