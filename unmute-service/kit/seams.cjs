/**
 * Kit-internal: the key test fakes travel under, and whether this process allows them at all.
 * Only kit/testing.cjs turns fakes on, and only tests load it (a guard test checks this), so in
 * Nodie and in the bridges every fake an integration forwards is dropped and the real, checked
 * transport is used. Not exported from the kit's index.
 */
const SEAMS = Symbol('nodie.kit.test-seams');
// interfaces: a fake os.networkInterfaces() (kit/hosts.cjs overlay check), honoured only when enabled.
const state = { enabled: false, interfaces: null };

/** Test fakes, if any, read from options. Always {} unless a test loaded kit/testing.cjs. */
const fakesIn = options => (state.enabled && options && options[SEAMS]) || {};

module.exports = { SEAMS, state, fakesIn };
