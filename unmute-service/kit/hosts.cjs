/**
 * Network policy for every integration: which hosts may be contacted, and the addresses to pin
 * the connection to once they have been checked.
 *
 * Local network by default: 127.0.0.0/8, ::1, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16,
 * fd00::/8 (also as IPv4-mapped IPv6) and "localhost". A name is looked up and allowed when every
 * address it resolves to is in those ranges, so LAN names (homeassistant.local, nas.lan,
 * ha.home.arpa, a container name) work without any opt-in; a name with any public answer is
 * refused. The owner allows other hosts with one switch (allowRemoteConnections: NODIE_ALLOW_REMOTE_CONNECTIONS,
 * or the older NODIE_ALLOW_REMOTE_AI); the caller passes it in as `allowRemote`, nothing here
 * reads the environment on its own. An internet service (weather) names its exact hosts instead,
 * which must resolve to public addresses. Results are short codes, never the URL.
 *
 * Plain CommonJS with no dependencies: loaded by the Electron main process (lib/ai-endpoints.js
 * re-exports it) and inside the Unmute container (mounted with the rest of kit/).
 */
const dns = require('node:dns/promises');
const net = require('node:net');
const os = require('node:os');
const seamState = require('./seams.cjs').state;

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
const inOverlayV4 = address => { const [a, b] = address.split('.').map(Number); return a === 100 && b >= 64 && b <= 127; };
/** Whether this computer has an interface address in 100.64.0.0/10 (it is on the tailnet). */
function overlayInterface() {
    let interfaces;
    try { interfaces = seamState.enabled && seamState.interfaces ? seamState.interfaces() : os.networkInterfaces(); } catch { return false; }
    return Object.values(interfaces || {}).some(list => Array.isArray(list) && list.some(i => i && net.isIPv4(i.address) && inOverlayV4(i.address)));
}
/*
 * A bridge runs in the voice service's container, which does not see the host's tailscale0. The
 * prepare step (on the Docker host) passes OVERLAY_MARKER=1 in the bridge's env when the host is on
 * the tailnet; the marker counts only in a bridge (kit serveStdio calls enterBridge()), never in
 * the app, where the interface check is the only test. Read when the kit loads, before a bridge
 * clears its configuration from the environment.
 */
const OVERLAY_MARKER = 'NODIE_ON_OVERLAY';
const bridge = { active: false, marked: process.env[OVERLAY_MARKER] === '1' };
function enterBridge() { bridge.active = true; }
const onOverlay = () => (bridge.active && bridge.marked) || overlayInterface();
/** The marker for a bridge's env, set when this (Docker host) computer is on the tailnet. */
const overlayEnv = () => (overlayInterface() ? { [OVERLAY_MARKER]: '1' } : {});
/**
 * A WireGuard-encrypted overlay address (Tailscale's ranges: 100.64.0.0/10, and fd7a:115c:a1e0::/48,
 * which fd00::/8 already counts as private). The traffic is encrypted on the wire, so under the
 * owner's remote switch plain http to it is allowed. Decided by the resolved address only, never by a
 * name such as *.ts.net, and the connection is pinned to that address. 100.64.0.0/10 is also
 * carrier-grade NAT space, so it counts as an overlay only while this computer has an interface
 * address in it (it is on the tailnet); otherwise it is treated as public.
 */
function overlayIp(ip) {
    const address = ip.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
    if (net.isIPv4(address)) return inOverlayV4(address) && onOverlay();
    return net.isIPv6(address) && /^fd7a:115c:a1e0:/.test(address);
}
/** Outside the home network and not on an encrypted overlay: the only addresses that need https. */
const needsHttps = ip => !privateIp(ip) && !overlayIp(ip);

/**
 * The original endpoint guard for speech, model and memory services (http/ws/neo4j/bolt URLs).
 * Returns null when allowed, or a reason code. Kept as lib/ai-endpoints.js had it, plus
 * `resolveNames` for connections (see checkedEndpoint).
 */
async function endpointRefusal(value, { allowRemote = false, lookup = defaultLookup, resolveNames = false } = {}) {
    if (allowRemote) return null;
    if (!value) return 'not-configured';
    let url;
    try { url = new URL(value); } catch { return 'bad-url'; }
    // http(s)/ws(s) for speech and models; neo4j/bolt for Reverie memory recall (NEO4J_URI).
    if (!['http:', 'https:', 'ws:', 'wss:', 'neo4j:', 'neo4j+s:', 'neo4j+ssc:', 'bolt:', 'bolt+s:', 'bolt+ssc:'].includes(url.protocol)) return 'bad-url';
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (net.isIP(host)) return privateIp(host) ? null : 'remote-host';
    if (host === 'localhost') return null;
    // AI endpoints keep their original rule (dotted names other than .local are remote without a
    // lookup); connections (resolveNames) look every name up and judge the answers.
    if (!resolveNames && !host.endsWith('.local') && host.includes('.')) return 'remote-host';
    let addresses;
    try { addresses = await lookup(host); } catch { return 'dns-failed'; }
    if (!Array.isArray(addresses) || !addresses.length) return 'dns-failed';
    return addresses.every(entry => privateIp(entry.address)) ? null : 'remote-host';
}

const truthy = value => ['1', 'true', 'yes'].includes(String(value || '').toLowerCase());
/** The owner's switch for AI services (speech, models): NODIE_ALLOW_REMOTE_AI. */
const allowRemoteAi = getConfig => truthy(getConfig('NODIE_ALLOW_REMOTE_AI'));
/**
 * The owner's switch for connections (integrations, Settings → Connections, node status):
 * NODIE_ALLOW_REMOTE_CONNECTIONS, or NODIE_ALLOW_REMOTE_AI, which gated them before it existed.
 * Settings Test, the saved connection, local voice and the bridge all use this one switch.
 */
const allowRemoteConnections = getConfig => truthy(getConfig('NODIE_ALLOW_REMOTE_CONNECTIONS')) || truthy(getConfig('NODIE_ALLOW_REMOTE_AI'));
/** The same switch as a bridge receives it (prepare scripts write NODIE_ALLOW_REMOTE_AI=1 into its env). */
const allowRemoteFromEnv = (env = process.env) => allowRemoteConnections(name => env[name]);

/**
 * Synchronous, lookup-free check for generating config: refuses only what no lookup can rescue
 * (a malformed URL, credentials, a public IP literal). Names are checked on every request.
 */
function staticRefusal(value) {
    let url;
    try { url = new URL(value); } catch { return 'bad-url'; }
    if (url.username || url.password) return 'bad-url';
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (net.isIP(host)) return privateIp(host) ? null : 'remote-host';
    return null;
}

/**
 * Check results that only this module creates. safeFetch({ checked }) and pinnedFetch(checked)
 * accept nothing else, so "already checked" cannot be claimed by passing a lookup function.
 */
const APPROVALS = new WeakMap();
function approve(host, addresses, { httpsOnly = false } = {}) {
    const result = { refusal: null, addresses, lookup: addresses ? pinnedLookup(addresses) : null };
    // httpsOnly: the host is outside the home network and the check required https for it, so a
    // later call made with this result over plain http is refused too.
    APPROVALS.set(result, { host, lookup: result.lookup, httpsOnly });
    return Object.freeze(result);
}
/** { host, lookup, httpsOnly } for a genuine check result, otherwise null. */
const approvalOf = checked => (checked && typeof checked === 'object' && APPROVALS.get(checked)) || null;

/**
 * Check a URL against the network policy and return the addresses the connection must be pinned to.
 *   allowRemote: the owner's opt-in for any host (passed in by the caller).
 *   allowHosts: exact hostnames of an internet service this integration may reach. They must
 *     resolve to public addresses only: an internet name pointed at the home network is refused.
 *   httpsForRemote: a host that is not on the local network may only be reached over https. On by
 *     default for every caller; only an explicit false turns it off.
 * Resolves a genuine { refusal: null, addresses, lookup } (addresses null for IP literals and
 * localhost, and for any name when allowRemote is set with httpsForRemote: false) or { refusal: code }:
 * bad-url, remote-host, private-host (an allowHosts name answering privately), insecure-remote,
 * dns-failed.
 */
async function checkHost(value, { allowRemote = false, allowHosts = [], lookup = defaultLookup, httpsForRemote = true } = {}) {
    let url;
    try { url = value instanceof URL ? value : new URL(value); } catch { return { refusal: 'bad-url' }; }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password) return { refusal: 'bad-url' };
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const secure = ['https:', 'wss:'].includes(url.protocol);
    // https outside the home network, except to an encrypted overlay address (decided per resolved address).
    // The approval of such a host is marked https-only, so a later safeFetch with it refuses http too.
    const outside = addresses => httpsForRemote !== false && (addresses ? addresses.some(a => needsHttps(a.address)) : needsHttps(host));
    const remote = (addresses = null) => (outside(addresses) && !secure ? { refusal: 'insecure-remote' } : null) || approve(host, addresses, { httpsOnly: outside(addresses) });
    const resolve = async () => {
        let addresses;
        try { addresses = await lookup(host); } catch { return null; }
        return Array.isArray(addresses) && addresses.length && addresses.every(a => a && typeof a.address === 'string' && net.isIP(a.address)) ? addresses : null;
    };
    if (net.isIP(host)) {
        if (privateIp(host)) return approve(host, null);
        return allowRemote ? remote() : { refusal: 'remote-host' };
    }
    if (host === 'localhost') return approve(host, null);
    if (allowHosts.includes(host)) {
        const addresses = await resolve();
        if (!addresses) return { refusal: 'dns-failed' };
        if (addresses.some(a => privateIp(a.address))) return { refusal: 'private-host' };
        const httpsOnly = httpsForRemote !== false;
        return (httpsOnly && !secure ? { refusal: 'insecure-remote' } : null) || approve(host, addresses, { httpsOnly });
    }
    // The owner allowed any host and the caller opted out of https: no answer is refused, so nothing to pin.
    if (allowRemote && httpsForRemote === false) return approve(host, null);
    const addresses = await resolve();
    if (!addresses) return { refusal: 'dns-failed' };
    if (addresses.every(a => privateIp(a.address))) return approve(host, addresses);
    return allowRemote ? remote(addresses) : { refusal: 'remote-host' };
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
 * The check for Settings → Connections and the doorbell (any scheme endpointRefusal accepts, for
 * sockets as well as requests), with the same LAN-name rule as checkHost: a name is looked up and
 * allowed when every answer is private. { refusal } or a genuine { refusal: null, lookup } where
 * lookup is null for IP literals and localhost (nothing to rebind).
 */
async function checkedEndpoint(value, { allowRemote = false, lookup, httpsForRemote = true } = {}) {
    let addresses = null;
    const resolve = lookup || defaultLookup;
    const refusal = await endpointRefusal(value, { allowRemote, resolveNames: true, lookup: async host => (addresses = await resolve(host)) });
    if (refusal) return { refusal };
    let url, host;
    try { url = new URL(value); host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch { return { refusal: 'bad-url' }; }
    // httpsForRemote: an address outside the home network (allowed only by the owner's switch) is
    // used over https (or wss) only, so a key is never sent in the clear across the internet. On by
    // default; only an explicit httpsForRemote: false turns it off.
    if (httpsForRemote !== false && allowRemote && host !== 'localhost') {
        if (!net.isIP(host) && !addresses) {
            try { addresses = await resolve(host); } catch { return { refusal: 'dns-failed' }; }
            if (!Array.isArray(addresses) || !addresses.length || !addresses.every(a => a && typeof a.address === 'string' && net.isIP(a.address))) return { refusal: 'dns-failed' };
        }
        const outside = net.isIP(host) ? needsHttps(host) : addresses.some(a => needsHttps(a.address));
        if (outside && !['https:', 'wss:'].includes(url.protocol)) return { refusal: 'insecure-remote' };
        return approve(host, addresses, { httpsOnly: outside });
    }
    return approve(host, addresses);
}

module.exports = { checkedEndpoint, DOCKER_HOST, privateIp, overlayIp, overlayEnv, enterBridge, OVERLAY_MARKER, endpointRefusal, allowRemoteAi, allowRemoteConnections, allowRemoteFromEnv, staticRefusal, checkHost, approvalOf, pinnedLookup };
