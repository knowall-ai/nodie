/**
 * Test-only injection for the kit's transport. Production code never imports this file except to
 * forward seams a unit test handed it (`...seams({ fetchImpl, lookup })` is {} when none were).
 *   fetchImpl    a fake WHATWG fetch: the policy, deadline, redirect and cap rules still apply,
 *                but the connection is not pinned
 *   requestImpl  a fake http.request (the real path, pinned, with a fake socket)
 *   lookup       a fake DNS lookup for the host check (the connection is pinned to its answers)
 * tests/conformance exercises the real path, unseamed, against real local servers.
 */
const SEAMS = Symbol('nodie.kit.test-seams');

function seams({ fetchImpl, requestImpl, lookup } = {}) {
    const given = Object.fromEntries(Object.entries({ fetchImpl, requestImpl, lookup }).filter(([, value]) => value));
    return Object.keys(given).length ? { [SEAMS]: given } : {};
}

module.exports = { SEAMS, seams };
