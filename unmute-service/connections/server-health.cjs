/** The server-health feed, written on this computer every 30 s. */
const { defineConnection } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'server-health', order: 80, name: 'Server health', description: 'Lets Nodie tell you how the server is doing: disks, backups and problems.', doc: 'docs/SOLUTION_DESIGN.adoc',
    status: { probe: 'feed', file: 'serverStatusFile', freshMs: 10 * 60 * 1000, checked: data => data?.state === 'checked' },
    copy: { feed: true, notSetUp: 'Nothing has sent a server status yet.' }
});
