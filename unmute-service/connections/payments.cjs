/**
 * BTCPay Server and LNbits: read-only invoice status, takings and wallet balance. A sibling of the
 * Bitcoin Core and LND rows (the node itself): it covers the shop and the wallet, never the node, and
 * like them it can never pay, refund or create anything. Set up from its private file (grouped
 * sub-service fields, so it has no Settings form yet); its tools are 'private' (balances).
 */
const { defineConnection } = require('./helpers.cjs');
const core = () => require('../payments-core.cjs');

module.exports = defineConnection({
    id: 'payments', order: 105, name: 'BTCPay and LNbits', description: 'Lets Nodie tell you whether an invoice was paid, what came in and the wallet balance. Read only: it can never pay, refund or create invoices.', doc: 'docs/PAYMENTS.adoc',
    // The kit's field vocabulary: one group per sub-service (the same list the setup file is checked against).
    fields: require('../payments-core.cjs').FIELDS,
    status: { probe: 'tool', localFile: ctx => ctx.getConfig('PAYMENTS_CONFIG_PATH'), validate: data => core().validConfig(data) },
    bridge: {
        server: 'payments', entry: 'payments-readonly.cjs', compose: 'compose.payments.yml',
        tools: () => core().DEFINITIONS.map(tool => tool.name),
        prepare: getConfig => require('../prepare-payments.cjs').paymentsMcpServers(getConfig).payments || null
    },
    local: {
        option: 'payments',
        create: ctx => require('../../lib/payments').createPaymentsSkill({ config: ctx.config, logger: ctx.logger }),
        topic: (text, history) => require('../../lib/payments').requiresPayments(text, history)
    }
});
