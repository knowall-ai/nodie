/** YouTube channels the household follows (lib/youtube-announcements.js). */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'youtube', order: 120, name: 'New YouTube videos', description: 'Nodie checks the channels you follow and tells you about new videos.', doc: 'docs/INSTALLATION.adoc', docSection: 'New YouTube videos',
    status: { probe: 'youtube' },
    copy: {
        unreachable: "YouTube didn't answer the last check. Nodie tries again later.",
        labels: { off: 'Switched off' },
        details: {
            heard: 'YouTube answered the last check.',
            'some-failed': "YouTube answered the last check, but some channels didn't.",
            waiting: "Following channels. Nodie hasn't checked them yet.",
            off: 'Switched off in Settings → Announcements.',
            'no-channels': "Switched on, but you aren't following any channels yet."
        }
    }
});
