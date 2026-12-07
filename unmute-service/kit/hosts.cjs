/**
 * Network policy for every integration: which hosts may be contacted, and the addresses to pin
 * the connection to once they have been checked.
 *
 * Local network only by default: 127.0.0.0/8, ::1, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16,
 * fd00::/8 (also as IPv4-mapped IPv6), "localhost", and *.local, single-label or Docker host-alias
 * names whose every address is in those ranges. Any other dotted hostname is refused without a
 * lookup. The owner opts into remote hosts with NODIE_ALLOW_REMOTE_AI=1; an internet service
 * (weather) names its exact hosts instead. Results are short codes, never the URL.
 *
 * Plain CommonJS with no dependencies: loaded by the Electron main process (lib/ai-endpoints.js
 * re-exports it) and inside the Unmute container (mounted with the rest of kit/).
 */
const dns = require('node:dns/promises');
const net = require('node:net');

const DOCKER_HOST = 'host.docker.internal';
const defaultLookup = host => dns.lookup(host, { all: true });

function privateV4(ip) {
    const [a, b] = ip.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
function privateIp(ip) {
    const address = ip.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
    if (net.isIPv4(address)) return privateV4(address);
    if (!net.isIPv6(address)) return false;
    if (address === '::1') return true;
    // IPv4-mapped IPv6, dotted (::ffff:10.0.0.1) or as URL parsing normalises it (::ffff:a00:1).
    const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return privateV4(mapped[1]);
    const hex = address.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) { const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16); return privateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
    return /^fd[0-9a-f]{2}:/.test(address);
}

/**
 * The original endpoint guard for speech, model and memory services (http/ws/neo4j/bolt URLs).
 * Returns null when allowed, or a reason code. Kept exactly as lib/ai-endpoints.js had it.
 */
async function endpointRefusal(value, { allowRemote = false, lookup = defaultLookup } = {}) {
    if (allowRemote) return null;
    if (!value) return 'not-configured';
    let url;
    try { url = new URL(value); } catch { return 'bad-url'; }
    // http(s)/ws(s) for speech and models; neo4j/bolt for Reverie memory recall (NEO4J_URI).
    if (!['http:', 'https:', 'ws:', 'wss:', 'neo4j:', 'neo4j+s:', 'neo4j+ssc:', 'bolt:', 'bolt+s:', 'bolt+ssc:'].includes(url.protocol)) return 'bad-url';
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (net.isIP(host)) return privateIp(host) ? null : 'remote-host';
    if (host === 'localhost') return null;
    if (!host.endsWith('.local') && host.includes('.')) return 'remote-host';
    let addresses;
    try { addresses = await lookup(host); } catch { return 'dns-failed'; }
    if (!Array.isArray(addresses) || !addresses.length) return 'dns-failed';
    return addresses.every(entry => privateIp(entry.address)) ? null : 'remote-host';
}

const truthy = value => ['1', 'true', 'yes'].includes(String(value || '').toLowerCase());
/** The owner's single "allow remote services" switch. */
const allowRemoteAi = getConfig => truthy(getConfig('NODIE_ALLOW_REMOTE_AI'));
const allowRemoteFromEnv = (env = process.env) => truthy(env.NODIE_ALLOW_REMOTE_AI);

/** Synchronous, lookup-free check for generating config; the full DNS check runs on every request. */
function staticRefusal(value) {
    let url;
    try { url = new URL(value); } catch { return 'bad-url'; }
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (net.isIP(host)) return privateIp(host) ? null : 'remote-host';
    if (host === 'localhost' || host === DOCKER_HOST) return null;
    return !host.endsWith('.local') && host.includes('.') ? 'remote-host' : null;
}

/**
 * Check a URL against the network policy and return the addresses the connection must be pinned to.
 *   allowHosts: exact hostnames of an internet service this integration may reach (e.g. an API host).
 *   allowRemote: the owner's opt-in for any host.
 * Resolves { refusal: null, addresses } (addresses null for IP literals and localhost, where there is
 * nothing to rebind) or { refusal: code }.
 */
async function checkHost(value, { allowRemote = false, allowHosts = [], lookup = defaultLookup } = {}) {
    let url;
    try { url = value instanceof URL ? value : new URL(value); } catch { return { refusal: 'bad-url' }; }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password) return { refusal: 'bad-url' };
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const resolve = async () => {
        let addresses;
        try { addresses = await lookup(host); } catch { return null; }
        return Array.isArray(addresses) && addresses.length && addresses.every(a => a && typeof a.address === 'string' && net.isIP(a.address)) ? addresses : null;
    };
    if (net.isIP(host)) return allowRemote || privateIp(host) ? { refusal: null, addresses: null } : { refusal: 'remote-host' };
    // A named internet host is pinned too, so it cannot be rebound onto the home network.
    if (allowHosts.includes(host)) {
        const addresses = await resolve();
        return addresses ? { refusal: null, addresses } : { refusal: 'dns-failed' };
    }
    // The owner allowed any host: no address is refused, so there is nothing to pin.
    if (allowRemote) return { refusal: null, addresses: null };
    if (host === 'localhost') return { refusal: null, addresses: null };
    if (host !== DOCKER_HOST && !host.endsWith('.local') && host.includes('.')) return { refusal: 'remote-host' };
    const addresses = await resolve();
    if (!addresses) return { refusal: 'dns-failed' };
    return addresses.every(a => privateIp(a.address)) ? { refusal: null, addresses } : { refusal: 'remote-host' };
}

/**
 * A dns.lookup-compatible function that only ever answers with the checked addresses, so the
 * connection cannot be rebound to another address after the check (from lib/doorbell.js).
 */
function pinnedLookup(addresses) {
    const list = addresses.map(a => ({ address: a.address, family: a.family === 6 || a.family === 4 ? a.family : (net.isIPv6(a.address) ? 6 : 4) }));
    return (_host, options, callback) => {
        const cb = typeof options === 'function' ? options : callback;
        const family = typeof options === 'object' && options ? options.family : (typeof options === 'number' ? options : 0);
        const usable = family === 4 || family === 6 ? list.filter(a => a.family === family) : list;
        if (!usable.length) { const error = new Error('no pinned address'); error.code = 'ENOTFOUND'; return process.nextTick(cb, error); }
        if (options && typeof options === 'object' && options.all) return process.nextTick(cb, null, usable);
        process.nextTick(cb, null, usable[0].address, usable[0].family);
    };
}

/**
 * endpointRefusal plus the pinned lookup for the addresses it checked (from lib/doorbell.js):
 * { refusal } or { refusal: null, lookup } where lookup is null for IP literals and localhost.
 * Accepts every scheme endpointRefusal does (http, ws, bolt...), for sockets as well as requests.
 */
async function checkedEndpoint(url, { allowRemote = false, lookup } = {}) {
    let addresses = null;
    const resolve = lookup || defaultLookup;
    const refusal = await endpointRefusal(url, { allowRemote, lookup: async host => (addresses = await resolve(host)) });
    if (refusal) return { refusal };
    if (!addresses) return { refusal: null, lookup: null }; // an IP literal or localhost: nothing to rebind
    return { refusal: null, lookup: pinnedLookup(addresses) };
}

module.exports = { checkedEndpoint, DOCKER_HOST, privateIp, endpointRefusal, allowRemoteAi, allowRemoteFromEnv, staticRefusal, checkHost, pinnedLookup };
