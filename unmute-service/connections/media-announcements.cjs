/** The Sonarr/Radarr listener (lib/media-announcements.js). */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'media-announcements', order: 110, name: 'New episodes and films', description: 'Sonarr and Radarr tell Nodie when something new arrives, so she can say so.', doc: 'docs/INSTALLATION.adoc', docSection: 'New episodes and films',
    status: { probe: 'media' },
    copy: {
        labels: { off: 'Switched off' },
        details: {
            heard: 'Listening, and Sonarr or Radarr has been in touch.',
            waiting: 'Listening. Nothing has arrived from Sonarr or Radarr yet.',
            off: 'Switched off in Settings → Announcements.',
            'needs-secret': 'Add MEDIA_WEBHOOK_SECRET (at least 16 characters) to .env, then restart Nodie.',
            'bad-address': 'The address it should listen on (MEDIA_WEBHOOK_HOST or MEDIA_WEBHOOK_PORT in .env) is not allowed.'
        }
    }
});
