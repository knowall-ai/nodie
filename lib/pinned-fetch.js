/**
 * A minimal fetch for Settings → Connections that connects only to the addresses the private-host
 * check approved (kit checkedEndpoint: no DNS rebinding between the check and the connection).
 * Never follows redirects, reads at most `maxBytes` of the body and has one overall deadline.
 * Now the integration kit's pinnedFetch (unmute-service/kit/safe-fetch.cjs); this path is kept.
 */
const { pinnedFetch } = require('../unmute-service/kit/safe-fetch.cjs');

module.exports = { pinnedFetch };
