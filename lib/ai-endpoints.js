/**
 * Guard for the speech and model services the Sofa voice service sends audio and transcripts to:
 * they must be on this machine or the home network, never the internet, unless the owner opts in
 * with NODIE_ALLOW_REMOTE_AI=1.
 *
 * Allowed: 127.0.0.0/8, ::1, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, fd00::/8 (also as
 * IPv4-mapped IPv6), "localhost", and *.local or single-label hostnames whose every address is in
 * those ranges. Any other hostname is refused without a lookup. Returns null when allowed, or a
 * short reason code for the log (never the URL).
 */
const dns = require('node:dns/promises');
const net = require('node:net');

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

async function endpointRefusal(value, { allowRemote = false, lookup = (host) => dns.lookup(host, { all: true }) } = {}) {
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

const allowRemoteAi = getConfig => ['1', 'true', 'yes'].includes(String(getConfig('NODIE_ALLOW_REMOTE_AI') || '').toLowerCase());

module.exports = { endpointRefusal, privateIp, allowRemoteAi };
