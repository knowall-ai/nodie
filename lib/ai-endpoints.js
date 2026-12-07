/**
 * Guard for the speech and model services the Sofa voice service sends audio and transcripts to:
 * they must be on this machine or the home network, never the internet, unless the owner opts in
 * with NODIE_ALLOW_REMOTE_AI=1. The implementation lives in the integration kit
 * (unmute-service/kit/hosts.cjs) so the Electron app and the Unmute bridges share one copy.
 */
const { endpointRefusal, privateIp, allowRemoteAi } = require('../unmute-service/kit/hosts.cjs');

module.exports = { endpointRefusal, privateIp, allowRemoteAi };
