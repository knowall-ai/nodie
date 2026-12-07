/**
 * Private MCP server entry for the read-only BTCPay/LNbits skill (connections/payments.cjs), merged into
 * generated/mcp.json by prepare-memory.cjs. Returns {} when PAYMENTS_CONFIG_PATH is unset (strictly opt-in).
 * A loopback URL is rewritten to the Docker host gateway (compose.payments.yml adds
 * host.docker.internal:host-gateway); override with PAYMENTS_DOCKER_HOST, e.g. a container name.
 * Remote servers need this connection's own "allowRemote": true and https; the bridge checks every
 * request again (kit safeFetch).
 *
 * Check the keys before enabling it (from the host; prints codes only, never keys):
 *   node unmute-service/prepare-payments.cjs --check [config-path]
 */
const path = require('node:path');
const kit = require('./kit/index.cjs');
const { loadConfig, createPayments, DEFAULT_CONFIG_PATH } = require('./payments-core.cjs');

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
function paymentsMcpServers(getConfig) {
    const file = getConfig('PAYMENTS_CONFIG_PATH');
    if (!file) return {};
    let config;
    try { config = loadConfig(file); }
    catch (error) { throw new Error(`Payments credentials at PAYMENTS_CONFIG_PATH could not be used (${error.code || 'unreadable'}; need a chmod-600 JSON file, see docs/PAYMENTS.adoc); fix or unset it. mcp.json was not changed.`); }
    const host = getConfig('PAYMENTS_DOCKER_HOST', kit.DOCKER_HOST || 'host.docker.internal');
    const inDocker = (name, value) => {
        if (!config.allowRemote && kit.staticRefusal(value)) throw new Error(`The ${name} address is not on the local network (set "allowRemote": true in the payments setup, https only). mcp.json was not changed.`);
        const url = new URL(value);
        if (LOOPBACK.includes(url.hostname)) url.hostname = host;
        return url.toString().replace(/\/+$/, '');
    };
    const env = { ...config, ...(config.btcpay ? { btcpay: { ...config.btcpay, url: inDocker('BTCPay', config.btcpay.url) } } : {}), ...(config.lnbits ? { lnbits: { ...config.lnbits, url: inDocker('LNbits', config.lnbits.url) } } : {}) };
    return { payments: { command: 'node', args: ['/app/nodie/payments-readonly.cjs'], env: { PAYMENTS_CONFIG: JSON.stringify(env) } } };
}

async function check(file = DEFAULT_CONFIG_PATH) {
    const result = await createPayments({ config: () => loadConfig(file) }).probe();
    console.log(JSON.stringify(result, null, 2));
    if (result.state !== 'ok') process.exitCode = 1;
}
if (require.main === module && process.argv[2] === '--check') check(process.argv[3] ? path.resolve(process.argv[3]) : undefined).catch(() => { console.error('Payments check failed'); process.exitCode = 1; });
module.exports = { paymentsMcpServers, check };
