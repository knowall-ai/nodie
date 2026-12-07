/** Frigate door cameras: announcements (Electron app) and read-only door history (both voice modes). */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'frigate', order: 106, name: 'Door cameras (Frigate)', description: 'Lets Nodie tell you when someone is at the door, with a picture, and say who has called.', doc: 'docs/FRIGATE.adoc',
    // Lists and several cameras live in the setup file; Settings shows the row and its status.
    fields: require('../frigate-core.cjs').FIELDS.map(field => ({ ...field })),
    // The app reports its door watcher's real state (main.js passes live.frigate → FrigateWatcher.liveStatus).
    status: { probe: 'live', timeoutState: 'unreachable' },
    // Its own words in Settings, where the shared ones were written for other connections.
    copy: {
        connected: 'Watching your door cameras now; Frigate answered the last check.',
        details: {
            'not-started': 'Set up, but not watching yet. Restart Nodie to start door announcements.',
            tested: 'Frigate answered a test just now; the first check of your cameras is on its way.',
            'not-applied': "Door announcements work, but the voice service hasn't been given the door cameras, so it can't answer door questions yet. Run the prepare step again (see the guide).",
            tls: "Nodie couldn't make a secure connection to Frigate: its https certificate isn't trusted. Check the certificate or use its local address.",
            'backing-off': "Frigate isn't answering, so Nodie is checking less often until it's back.",
            'remote-host': "Frigate's address isn't on your home network, so Nodie won't connect. Use its local address, or see the guide.",
            'insecure-remote': "Frigate is outside your home network without https, so Nodie won't send the token. Use https or its local address.",
            refused: 'Frigate refused the access token. Check the token in the setup file.',
            invalid: 'The Frigate setup file is not valid; it may be in the old format. See the guide.',
            'not-private': 'The Frigate setup file must be readable only by you (chmod 600).'
        }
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
