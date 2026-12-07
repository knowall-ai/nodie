/** YouTube channels the household follows (lib/youtube-announcements.js). */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'youtube', name: 'New YouTube videos', description: 'Nodie checks the channels you follow and tells you about new videos.', doc: 'docs/INSTALLATION.adoc',
    status: { probe: 'youtube' }
});
