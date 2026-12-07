/** Conformance fixture: BTCPay Server and LNbits (read-only invoices, takings and balance). */
const fs = require('node:fs');
const path = require('node:path');

const STORE = 'ConformanceStore0123456789';
const setup = ({ base, secret }) => ({ btcpay: { url: base, storeId: STORE, apiKey: secret }, lnbits: { url: base, invoiceKey: secret } });
// Every call needs a fresh genuine turn (published by the backend from chat history).
const turn = () => ({ utterance: 'Nodie, did that invoice get paid?', previousUser: '', previousAssistant: '', at: Date.now() / 1000 });
const now = () => Math.floor(Date.now() / 1000);

module.exports = {
    id: 'payments',
    bridge: 'unmute-service/payments-readonly.cjs',
    network: 'lan',
    scrub: ['PAYMENTS_'],
    maxChars: 2000,
    env: context => ({ PAYMENTS_CONFIG: JSON.stringify(setup(context)), NODIE_HA_TURN: JSON.stringify(turn()) }),
    respond: (req, { hostile, HOSTILE }) => {
        const text = hostile ? HOSTILE : 'Coffee';
        const route = req.path.split('?')[0];
        if (route === '/api/v1/api-keys/current') return { permissions: ['btcpay.store.canviewinvoices', 'btcpay.store.canviewstoresettings', 'btcpay.store.canviewwallet'] };
        if (route === `/api/v1/stores/${STORE}/rates`) return [{ currencyPair: 'BTC_GBP', rate: '50000' }];
        if (route === `/api/v1/stores/${STORE}/invoices`) return Array.from({ length: hostile ? 8 : 1 }, (_, i) => ({ id: `ConformanceInvoice00000${i}`, status: 'Settled', amount: '0.0001', currency: 'BTC', createdTime: now() - 60 - i, metadata: { itemDesc: text, orderId: text, buyerEmail: text } }));
        if (route.endsWith('/wallet') && route.startsWith('/api/v1/stores/')) return { balance: '0.01', confirmedBalance: '0.01', unconfirmedBalance: '0' };
        if (route === '/api/v1/wallet') return { name: text, balance: 2_000_000 };
        if (route === '/api/v1/payments') return Array.from({ length: hostile ? 8 : 1 }, (_, i) => ({ payment_hash: String(i).repeat(64), amount: 1_000_000, status: 'success', memo: text, time: new Date(Date.now() - 120_000 - i).toISOString() }));
        return [404, { detail: 'not found' }];
    },
    reads: [['invoice_status', {}], ['payments_received', { period: 'today' }], ['wallet_balance', {}]],
    ok: result => result?.status === 'ok' && (result.results?.length > 0 || result.total?.count > 0 || result.lnbits?.state === 'ok'),
    /** The in-process path local voice uses (lib/payments.js with a private config file). */
    local: context => {
        const file = path.join(context.dir, 'payments.json');
        fs.writeFileSync(file, JSON.stringify(setup(context)), { mode: 0o600 });
        const skill = require('../../../lib/payments').createPaymentsSkill({ config: key => ({ PAYMENTS_CONFIG_PATH: file })[key] });
        return (name, args) => skill.call(name, args, { turn: turn() });
    }
};
