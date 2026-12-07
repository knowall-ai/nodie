/**
 * Nodie integration kit: the shared plumbing every connection uses, so each integration is only
 * "what to ask the service and how to shape the answer". Plain CommonJS with no Electron imports:
 * the Electron main process requires it from unmute-service/kit/, and the Unmute container mounts
 * this directory once at /app/nodie/kit (compose.override.yml). See docs/INTEGRATIONS.adoc.
 */
module.exports = {
    ...require('./hosts.cjs'),
    ...require('./safe-fetch.cjs'),
    ...require('./config.cjs'),
    ...require('./untrusted.cjs'),
    ...require('./log.cjs'),
    ...require('./intent.cjs'),
    ...require('./tool.cjs'),
    ...require('./poller.cjs'),
    ...require('./worker.cjs')
};
// Test seams (kit/testing.cjs) are deliberately not re-exported here.
