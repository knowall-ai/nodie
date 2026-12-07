/** The Sonarr/Radarr listener (lib/media-announcements.js). */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'media-announcements', name: 'New episodes and films', description: 'Sonarr and Radarr tell Nodie when something new arrives, so she can say so.', doc: 'docs/INSTALLATION.adoc',
    status: { probe: 'media' }
});
