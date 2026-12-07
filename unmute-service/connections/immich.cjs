/** Immich photos: read-only family photo slideshows on the TV (lib/immich.js, docs/IMMICH.adoc). No bridge: the key stays in the app. */
const path = require('node:path');
const { defineConnection, httpAddress, defaultFetch, fail, passes, pick, statusCode, CONFIG_DIR } = require('./helpers.cjs');

module.exports = defineConnection({
    id: 'immich', order: 65, name: 'Immich photos', description: 'Shows family photos on the TV when you ask. Read only, and only the albums and people you choose.', doc: 'docs/IMMICH.adoc',
    fields: [
        { key: 'url', kind: 'address', label: 'Address', placeholder: 'http://immich.local:2283', required: true },
        { key: 'apiKey', kind: 'secret', label: 'API key (read only)', help: 'In Immich: Account Settings → API Keys. Give it only asset.read, asset.view, album.read and person.read.', required: true },
        { key: 'albums', kind: 'list', label: 'Family albums', help: 'The albums the TV may show, one per line. Nothing else can be searched.', required: true, max: 10 },
        { key: 'people', kind: 'list', label: 'People you can ask for by name', help: 'One per line, as named in Immich. Leave empty to turn off searching by name.', max: 20 }
    ],
    // The app checks it itself (main.js passes live.immich): key read-only, family albums present.
    status: { probe: 'live', timeoutState: 'unreachable' },
    settings: {
        setupFile: path.join(CONFIG_DIR, 'immich.json'),
        // Kept from the setup file: no field in the form.
        extras: data => pick(data, ['smartSearch', 'slideSeconds', 'allowUnverifiedKey']),
        // The form's albums are required (the setup file may leave them empty: she then says none are switched on).
        normalise: (input, extras = {}) => passes(() => {
            const { formList } = require('./helpers.cjs');
            const albums = formList(input.albums || ''), people = formList(input.people || '');
            if (!Array.isArray(albums)) throw new Error('albums');
            return require('../../lib/immich').validConfig({ ...pick(extras, ['smartSearch', 'slideSeconds', 'allowUnverifiedKey']), url: httpAddress(input.url), apiKey: String(input.apiKey || '').trim(), albums, ...(Array.isArray(people) ? { people } : {}) });
        }),
        /** One read-only check: the key's permissions must be reported and read-only. */
        async test(config, { fetchImpl = defaultFetch() } = {}) {
            const { READ_ONLY_PERMISSIONS } = require('../../lib/immich');
            let response;
            try { response = await fetchImpl(config.url + '/api/api-keys/me', { headers: { 'x-api-key': config.apiKey, Accept: 'application/json' }, redirect: 'error' }); }
            catch (error) { fail(error?.name === 'TimeoutError' ? 'timeout' : 'unreachable'); }
            if (response.status === 401) fail('refused-credentials');
            if (!response.ok) { if (config.allowUnverifiedKey) return; fail(response.status === 403 || response.status === 404 ? 'not-read-only' : statusCode(response)); }
            let key;
            try { key = await response.json(); } catch { fail('bad-reply'); }
            const permissions = key?.permissions;
            if (!Array.isArray(permissions) || !permissions.length || permissions.some(p => !READ_ONLY_PERMISSIONS.has(p))) fail('not-read-only');
        }
    }
});
