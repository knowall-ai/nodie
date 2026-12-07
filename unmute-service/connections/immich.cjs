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
    // Its own words in Settings, where the shared ones were written for other connections.
    copy: {
        connected: 'Answering now, with a read-only key and your family albums.',
        details: {
            'bad-address': "The photo library's address isn't on your home network, or isn't https. Check the address.",
            invalid: 'The photo library setup is not valid. Set it up again.',
            'not-read-only': 'The key can do more than look at photos, so Nodie will not use it. Make a read-only key (see the guide).',
            'key-unverified': "Nodie can't confirm the key is read-only, so she won't use it. Update Immich, or see the guide.",
            'no-albums': "None of the family albums you listed were found in Immich. Check the album names.",
            refused: 'Immich refused the key. Make a new read-only key and enter it again.'
        },
        results: {
            'not-read-only': 'Not saved: that Immich key can do more than look at photos. Make a key with only asset.read, asset.view, album.read and person.read.',
            'key-unverified': "Not saved: Immich didn't say what this key may do, so Nodie can't confirm it is read-only. Update Immich, or see the guide.",
            'no-albums': "Not saved: none of the family albums you listed were found. Check the names match Immich, one per line."
        }
    },
    settings: {
        // Only a key proven read-only, that can see a listed family album, is kept.
        testBeforeSave: true,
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
        /** Read-only checks: the key's permissions must be reported and read-only, and a listed family album must exist. */
        async test(config, { fetchImpl = defaultFetch() } = {}) {
            const { READ_ONLY_PERMISSIONS } = require('../../lib/immich');
            const get = async pathname => {
                try { return await fetchImpl(config.url + '/api' + pathname, { headers: { 'x-api-key': config.apiKey, Accept: 'application/json' }, redirect: 'error' }); }
                catch (error) { fail(error?.name === 'TimeoutError' ? 'timeout' : 'unreachable'); }
            };
            const body = async response => { try { return await response.json(); } catch { fail('bad-reply'); } };
            const response = await get('/api-keys/me');
            if (response.status === 401) fail('refused-credentials');
            if (!response.ok && !config.allowUnverifiedKey) fail(response.status === 403 || response.status === 404 ? 'key-unverified' : statusCode(response));
            if (response.ok) {
                const permissions = (await body(response))?.permissions;
                if (!Array.isArray(permissions) || !permissions.length || permissions.some(p => !READ_ONLY_PERMISSIONS.has(p))) fail('not-read-only');
            }
            const albums = await get('/albums');
            if (albums.status === 401) fail('refused-credentials');
            if (!albums.ok) fail(statusCode(albums));
            const list = await body(albums), fold = value => String(value ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
            const wanted = new Set((config.albums || []).map(fold));
            if (!Array.isArray(list) || !list.some(album => wanted.has(fold(album?.albumName)) || wanted.has(fold(album?.id)))) fail('no-albums');
        }
    }
});
