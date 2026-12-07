/**
 * Test-only injection for the kit's transport. Only tests load this file (a guard test in
 * tests/unit/integration-kit.test.js fails if anything else does); loading it is what lets the
 * kit honour fakes in this process. Production code forwards whatever a test handed it through
 * kit.transportFor(), which returns {} in any process that never loaded this file.
 *   fetchImpl    a fake WHATWG fetch: the policy, deadline, redirect and cap rules still apply,
 *                but the connection is not pinned
 *   requestImpl  a fake http.request (the real path, pinned, with a fake socket)
 *   lookup       a fake DNS lookup for the host check (the connection is pinned to its answers)
 * tests/conformance exercises the real path, unseamed, against real local servers.
 */
const { SEAMS, state } = require('./seams.cjs');

state.enabled = true;

function seams({ fetchImpl, requestImpl, lookup } = {}) {
    const given = Object.fromEntries(Object.entries({ fetchImpl, requestImpl, lookup }).filter(([, value]) => value));
    return Object.keys(given).length ? { [SEAMS]: given } : {};
}

module.exports = { SEAMS, seams };
