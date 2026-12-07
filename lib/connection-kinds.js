/**
 * Connections the owner can add, change and remove in Settings → Connections. Each kind lists its
 * fields (shown in the editor), turns the editor's input into a validated config (`normalise`,
 * which throws a ConnectionError with a fixed code) and can `test` a config with one read-only call.
 *
 * Field kinds: 'address' and 'text' are shown back; 'secret' (tokens, keys, passwords, macaroons)
 * is kept in the OS keyring and never sent back to the page; 'certificate' is public but long, so
 * it is kept but shown only as "Saved".
 *
 * `setupFile` / `extras`: settings with no field in the form (Home Assistant's exclude list and music
 * players, the weather's time zone, cache and daily limit) are taken from the private setup file and
 * kept with the saved connection, so saving in Settings never drops them.
 *
 * Result and error codes are fixed words, mapped to sentences by modules/settings-copy.js; nothing
 * a service replies, and no address or secret, is ever put in one.
 */
const { endpointRefusal } = require('./ai-endpoints');
const { CONNECTIONS } = require('../unmute-service/connections/index.cjs');
const { ConnectionError, httpAddress } = require('../unmute-service/connections/helpers.cjs');

/**
 * A view of the connection manifests (unmute-service/connections/*.cjs): every connection with a
 * `settings` section, as { fields, normalise, test, setupFile, extras, remote, testBeforeSave, mcpServer }.
 */
const KINDS = Object.freeze(Object.fromEntries(CONNECTIONS.filter(connection => connection.settings).map(connection => [connection.id, Object.freeze({
    fields: connection.fields, ...connection.settings, ...(connection.bridge?.serverEntry ? { mcpServer: connection.bridge.serverEntry } : {})
})])));

/**
 * The private-host check (kit checkedEndpoint): { refusal } or { refusal: null, lookup },
 * where `lookup` pins the connection to the addresses that were checked.
 */
async function checkAddress(kind, config, { allowRemote = false, lookup } = {}) {
    if (kind.remote || !config.url) return { refusal: null, lookup: null };
    const checked = await require('./doorbell').checkedEndpoint(config.url, { allowRemote, ...(lookup ? { lookup } : {}) });
    const refusal = checked.refusal === 'bad-url' ? 'invalid' : checked.refusal === 'dns-failed' ? 'unreachable' : checked.refusal;
    return { refusal: refusal || null, lookup: checked.lookup || null };
}
/** Whether an allowed address is outside the home network (only possible when the owner opted in). */
async function isRemote(kind, config, { lookup } = {}) {
    if (kind.remote || !config.url) return false;
    return await endpointRefusal(config.url, { ...(lookup ? { lookup } : {}) }) === 'remote-host';
}
/** scheme://host:port of an address, for deciding whether a saved secret may be reused. */
function origin(value) { try { const url = new URL(String(value || '').trim()); return `${url.protocol}//${url.hostname.toLowerCase()}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`; } catch { return null; } }

module.exports = { KINDS, ConnectionError, checkAddress, isRemote, origin, httpAddress };
