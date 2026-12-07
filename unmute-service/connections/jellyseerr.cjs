/** Jellyseerr: search, request status and the request queue (read-only), and film or series requests behind the turn-intent check. */
const path = require('node:path');
const { defineConnection, httpAddress, probe, defaultFetch, fail, passes, statusCode } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'jellyseerr', order: 35, name: 'Jellyseerr', description: 'Lets Nodie request films and series, and say what is waiting to download.', doc: 'docs/JELLYSEERR.adoc',
    fields: [
        { key: 'url', kind: 'address', label: 'Address', placeholder: 'http://jellyseerr.local:5055', required: true },
        { key: 'apiKey', kind: 'secret', label: 'API key', help: 'In Jellyseerr: Settings → General → API Key.', required: true },
        { key: 'userId', kind: 'integer', label: 'Request as user number', help: 'A Jellyseerr user with only the Request permission (no Admin, Manage Requests or Auto-Approve).', min: 1, max: 1e9, required: true }
    ],
    status: { probe: 'tool', intentModel: true, localFile: ctx => ctx.getConfig('JELLYSEERR_CONFIG_PATH') || path.join(ctx.configDir, 'jellyseerr.json'), // The key may live in JELLYSEERR_API_KEY instead of the file, so a file without one still counts as set up.
        validate: data => require('../jellyseerr-core.cjs').fromRaw({ apiKey: 'k'.repeat(16), ...data }).state === 'ok' },
    copy: {
        results: {
            'auto-approve-user': 'Not saved: that user would approve requests automatically. Choose a user with only the Request permission.',
            'no-user': 'Not saved: that user number was not found in Jellyseerr.'
        }
    },
    bridge: {
        server: 'jellyseerr', entry: 'jellyseerr-mcp.cjs', compose: 'compose.jellyseerr.yml',
        tools: () => require('../jellyseerr-core.cjs').TOOL_NAMES,
        prepare: getConfig => require('../prepare-jellyseerr.cjs').jellyseerrMcpServer({ getConfig }),
        serverEntry: (config, host, options) => require('../prepare-jellyseerr.cjs').jellyseerrServerEntry(config, host, options)
    },
    local: {
        option: 'jellyseerr',
        // A connection saved in Settings is used before the private setup file; the intent model follows the AI switch.
        create: ctx => require('../../lib/jellyseerr').createJellyseerrSkill({ config: ctx.config, saved: () => ctx.saved('jellyseerr'), logger: ctx.logger, allowRemote: ctx.allowRemote, allowRemoteModel: ctx.allowRemoteAi }),
        // Request or media turns, or a short follow-up such as yes to her own "shall I request it?".
        topic: (text, history) => require('../../lib/jellyseerr').requiresRequests(text, history),
        refresh: skill => skill?.refresh?.()
    },
    settings: {
        // Never save a key or user that would request as an auto-approver.
        testBeforeSave: true,
        normalise: input => passes(() => {
            const result = require('../jellyseerr-core.cjs').fromRaw({ url: httpAddress(input.url), apiKey: String(input.apiKey || '').trim(), userId: input.userId });
            if (result.state !== 'ok' || !result.config.userId) throw new Error('invalid');
            return { ...result.config };
        }),
        // Read-only: the key works, the user exists, and its requests would wait for approval.
        async test(config, { fetchImpl = defaultFetch() } = {}) {
            const response = await probe(fetchImpl, `${config.url}/api/v1/user/${config.userId}`, { headers: { Accept: 'application/json', 'X-Api-Key': config.apiKey } });
            if (response.status === 404) fail('no-user');
            if (!response.ok) fail(statusCode(response));
            let user;
            try { user = await response.json(); } catch { fail('bad-reply'); }
            if (user?.id !== config.userId || !Number.isInteger(user?.permissions)) fail('no-user');
            if (user.permissions & require('../jellyseerr-core.cjs').AUTO_APPROVE_BITS) fail('auto-approve-user');
        }
    }
});
