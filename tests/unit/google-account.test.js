const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path');
const { GoogleAccount, requestJson, validateDeviceCode, firstName, cleanTitle, SCOPES, ENDPOINTS, MAX_CHANNELS, KEY } = require('../../lib/google-account');
const { FollowedChannels, validateIds, MAX_FOLLOWED } = require('../../lib/youtube-channels');

const REFRESH = 'fixture-refresh-token', ACCESS = 'fixture-access-token', DEVICE = 'fixture-device-code';
const SECRETS = [REFRESH, ACCESS, DEVICE, 'fixture-client-secret', 'fixture-access-2', 'fixture-refresh-2'];
const channelId = n => `UC${String(n).padStart(22, '0')}`;
const json = (status, body, headers = {}) => new Response(body === null ? '' : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/**
 * A fake Google: `routes` maps an endpoint to a list of replies (the last one repeats) or a
 * function. Every request is recorded with its parsed form body and headers.
 */
function fakeGoogle(routes) {
    const requests = [], seen = {};
    const fetch = async (url, init = {}) => {
        const base = url.split('?')[0];
        const form = init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null;
        requests.push({ url, base, init, form, query: Object.fromEntries(new URL(url).searchParams) });
        const route = routes[base];
        if (!route) throw new Error(`unexpected request to ${base}`);
        if (typeof route === 'function') return route({ url, init, form, query: Object.fromEntries(new URL(url).searchParams) });
        const index = seen[base] = (seen[base] ?? -1) + 1;
        const reply = route[Math.min(index, route.length - 1)];
        return typeof reply === 'function' ? reply({ url, init, form }) : reply.clone();
    };
    return { fetch, requests, to: base => requests.filter(r => r.base === base) };
}

function fixture({ routes = {}, configured = true, secure = true } = {}) {
    const data = {}, logs = [], changes = [], waits = [];
    let clock = 1_000_000;
    const store = { get: key => data[key], set: (key, value) => { data[key] = structuredClone(value); }, delete: key => { delete data[key]; } };
    const safeStorage = { isEncryptionAvailable: () => secure, getSelectedStorageBackend: () => 'gnome_libsecret', encryptString: s => Buffer.from('sealed:' + Buffer.from(s).toString('hex')), decryptString: b => Buffer.from(b.toString().replace(/^sealed:/, ''), 'hex').toString() };
    const google = fakeGoogle(routes);
    const account = new GoogleAccount({
        store, safeStorage, fetch: google.fetch,
        clientId: () => configured ? 'fixture-client.apps.googleusercontent.com' : null,
        clientSecret: () => configured ? 'fixture-client-secret' : null,
        wait: async ms => { waits.push(ms); clock += ms; },
        now: () => clock,
        log: (event, code) => logs.push([event, code]),
        onChange: status => changes.push(structuredClone(status))
    });
    return { account, data, logs, changes, waits, google, store, safeStorage, tick: ms => { clock += ms; } };
}
const deviceReply = (extra = {}) => json(200, { device_code: DEVICE, user_code: 'ABCD-EFGH', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5, ...extra });
const tokenReply = (extra = {}) => json(200, { access_token: ACCESS, expires_in: 3599, refresh_token: REFRESH, scope: SCOPES.join(' '), token_type: 'Bearer', ...extra });
const pending = () => json(428, { error: 'authorization_pending', error_description: 'Precondition Required' });
const channelReply = title => json(200, { items: [{ snippet: { title } }] });
const assertNoSecrets = (value, label) => { const text = JSON.stringify(value); for (const secret of SECRETS) assert.ok(!text.includes(secret), `${label} leaked ${secret}`); };

async function signIn(f) {
    const shown = await f.account.startSignIn();
    await f.account.polling;
    return shown;
}

test('device flow asks for YouTube read-only only, shows the code, and stores the refresh token sealed', async () => {
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [pending(), pending(), tokenReply()], [ENDPOINTS.channels]: [channelReply('Ben Weeks')] } });
    const shown = await f.account.startSignIn();
    assert.deepEqual({ state: shown.state, code: shown.code, url: shown.url }, { state: 'waiting', code: 'ABCD-EFGH', url: 'google.com/device' });
    assert.equal(shown.expiresAt, 1_000_000 + 1800 * 1000);
    await f.account.polling;
    const [device] = f.google.to(ENDPOINTS.deviceCode);
    assert.equal(device.form.scope, 'https://www.googleapis.com/auth/youtube.readonly');
    assert.equal(device.form.client_id, 'fixture-client.apps.googleusercontent.com');
    assert.ok(!('client_secret' in device.form), 'the device code request needs only the client id');
    const polls = f.google.to(ENDPOINTS.token);
    assert.equal(polls.length, 3);
    for (const poll of polls) assert.deepEqual(poll.form, { client_id: 'fixture-client.apps.googleusercontent.com', client_secret: 'fixture-client-secret', device_code: DEVICE, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    assert.deepEqual(f.waits, [5000, 5000, 5000]);
    const status = f.account.status();
    assert.equal(status.state, 'signed-in'); assert.equal(status.name, 'Ben');
    assert.ok(f.data[KEY].encryptedRefreshToken); assert.ok(!JSON.stringify(f.data).includes(REFRESH), 'refresh token stored only sealed');
    assert.ok(!JSON.stringify(f.data).includes(ACCESS), 'access token never stored');
    assert.equal(f.google.to(ENDPOINTS.channels)[0].init.headers.Authorization, `Bearer ${ACCESS}`);
});

test('every request refuses redirects and has a timeout', async () => {
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply()], [ENDPOINTS.channels]: [channelReply('A')], [ENDPOINTS.subscriptions]: [json(200, { items: [] })], [ENDPOINTS.revoke]: [json(200, {})] } });
    await signIn(f); await f.account.subscriptions(); await f.account.signOut();
    assert.ok(f.google.requests.length >= 5);
    for (const request of f.google.requests) { assert.equal(request.init.redirect, 'error'); assert.ok(request.init.signal instanceof AbortSignal); }
});

test('slow_down adds five seconds to the interval for the rest of the sign-in', async () => {
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply({ interval: 5 })], [ENDPOINTS.token]: [pending(), json(403, { error: 'slow_down' }), pending(), json(403, { error: 'slow_down' }), pending(), tokenReply()], [ENDPOINTS.channels]: [channelReply('A')] } });
    await signIn(f);
    assert.deepEqual(f.waits, [5000, 5000, 10000, 10000, 15000, 15000]);
    assert.equal(f.account.status().state, 'signed-in');
    assert.ok(f.logs.some(([, code]) => code === 'slow-down'));
});

test('access_denied ends the sign-in, stores nothing and says so plainly', async () => {
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [pending(), json(403, { error: 'access_denied' })] } });
    await signIn(f);
    const status = f.account.status();
    assert.equal(status.state, 'signed-out'); assert.equal(status.messageCode, 'denied'); assert.match(status.message, /cancelled/);
    assert.equal(f.data[KEY], undefined);
    assert.equal(f.google.to(ENDPOINTS.token).length, 2, 'stops polling after a refusal');
});

test('an expired code ends the sign-in: expired_token, invalid_grant, or the deadline passing', async () => {
    for (const reply of [json(400, { error: 'expired_token' }), json(400, { error: 'invalid_grant' })]) {
        const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [pending(), reply] } });
        await signIn(f);
        assert.equal(f.account.status().messageCode, 'expired'); assert.equal(f.account.status().state, 'signed-out');
    }
    // Google keeps saying "pending" until the code's lifetime is over: Nodie stops by herself.
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply({ expires_in: 60, interval: 5 })], [ENDPOINTS.token]: [pending()] } });
    await signIn(f);
    assert.equal(f.account.status().messageCode, 'expired');
    assert.equal(f.google.to(ENDPOINTS.token).length, 11);
});

test('cancel stops polling; a dropped connection while waiting is retried', async () => {
    let calls = 0, account;
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: () => { calls++; if (calls === 1) throw new TypeError('network'); if (calls === 3) account.cancelSignIn(); return pending(); } } });
    account = f.account;
    await signIn(f);
    assert.equal(f.account.status().state, 'signed-out'); assert.equal(f.account.status().message, null);
    assert.equal(calls, 3);
    assert.ok(f.logs.some(([, code]) => code === 'cancelled'));
});

test('a wrong client type or Workspace policy is reported without detail from Google', async () => {
    for (const [error, code] of [['invalid_client', 'client'], ['admin_policy_enforced', 'policy'], ['org_internal', 'policy']]) {
        const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [json(401, { error, error_description: 'fixture-client-secret' })] } });
        await assert.rejects(f.account.startSignIn(), e => e.code === code && !e.message.includes('fixture'));
    }
    const f = fixture({ configured: false });
    assert.equal(f.account.status().state, 'unconfigured');
    await assert.rejects(f.account.startSignIn(), e => e.code === 'unconfigured');
    const insecure = fixture({ secure: false, routes: { [ENDPOINTS.deviceCode]: [deviceReply()] } });
    await assert.rejects(insecure.account.startSignIn(), e => e.code === 'keyring');
    assert.equal(insecure.google.requests.length, 0, 'no keyring: no sign-in is started');
});

test('Google granting less than YouTube read-only is refused', async () => {
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply({ scope: 'openid' })] } });
    await signIn(f);
    assert.equal(f.account.status().messageCode, 'scope'); assert.equal(f.data[KEY], undefined);
});

test('device code responses are validated strictly', () => {
    const good = { device_code: DEVICE, user_code: 'ABCD-EFGH', verification_url: 'https://www.google.com/device', expires_in: 1800, interval: 5 };
    assert.equal(validateDeviceCode(good).shownUrl, 'google.com/device');
    assert.equal(validateDeviceCode({ ...good, interval: undefined }).interval, 5);
    for (const patch of [{ verification_url: 'http://www.google.com/device' }, { verification_url: 'https://evil.example/device' }, { verification_url: 'https://google.com.evil.example/device' }, { verification_url: 'https://user@www.google.com/device' }, { verification_url: 'https://www.google.com/device?x=1' }, { user_code: '<script>' }, { user_code: '' }, { device_code: 42 }, { expires_in: 0 }, { expires_in: 99999 }, { interval: 0 }, { interval: 1.5 }])
        assert.throws(() => validateDeviceCode({ ...good, ...patch }), e => e.code === 'bad-response', JSON.stringify(patch));
    assert.throws(() => validateDeviceCode(null)); assert.throws(() => validateDeviceCode([]));
});

test('responses are size-capped and must be JSON; redirects count as unreachable', async () => {
    const big = { fetch: async () => new Response('x'.repeat(70 * 1024), { status: 200 }) };
    await assert.rejects(requestJson(big.fetch, 'https://oauth2.googleapis.com/token'), e => e.code === 'bad-response');
    const declared = { fetch: async () => new Response('{}', { status: 200, headers: { 'content-length': String(10 * 1024 * 1024) } }) };
    await assert.rejects(requestJson(declared.fetch, 'https://oauth2.googleapis.com/token'), e => e.code === 'bad-response');
    await assert.rejects(requestJson(async () => new Response('<html>', { status: 200 }), 'https://oauth2.googleapis.com/token'), e => e.code === 'bad-response');
    await assert.rejects(requestJson(async () => { throw new TypeError('redirect mode is set to error'); }, 'https://oauth2.googleapis.com/token'), e => e.code === 'unreachable');
    assert.deepEqual(await requestJson(async () => new Response('', { status: 200 }), 'https://x.example'), { status: 200, json: null });
});

test('the access token is refreshed when it runs out, once for parallel callers', async () => {
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply(), json(200, { access_token: 'fixture-access-2', expires_in: 3599, scope: SCOPES[0], token_type: 'Bearer' })], [ENDPOINTS.channels]: [channelReply('A')] } });
    await signIn(f);
    assert.equal(await f.account.accessToken(), ACCESS);
    f.tick(3600 * 1000);
    const [a, b] = await Promise.all([f.account.accessToken(), f.account.accessToken()]);
    assert.equal(a, 'fixture-access-2'); assert.equal(b, 'fixture-access-2');
    const refreshes = f.google.to(ENDPOINTS.token).filter(r => r.form.grant_type === 'refresh_token');
    assert.equal(refreshes.length, 1);
    assert.deepEqual(refreshes[0].form, { client_id: 'fixture-client.apps.googleusercontent.com', client_secret: 'fixture-client-secret', refresh_token: REFRESH, grant_type: 'refresh_token' });
});

test('a rotated refresh token is kept; a revoked one signs Nodie out', async () => {
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply(), json(200, { access_token: 'fixture-access-2', expires_in: 3599, refresh_token: 'fixture-refresh-2' }), json(400, { error: 'invalid_grant' })], [ENDPOINTS.channels]: [channelReply('A')] } });
    await signIn(f);
    await f.account.accessToken({ force: true });
    assert.equal(f.account.refreshToken(), 'fixture-refresh-2');
    await assert.rejects(f.account.accessToken({ force: true }), e => e.code === 'revoked');
    assert.equal(f.account.status().state, 'signed-out'); assert.equal(f.account.status().messageCode, 'revoked');
    assert.equal(f.data[KEY], undefined);
});

test('sign out revokes the token at Google and deletes it, even when Google cannot be reached', async () => {
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply()], [ENDPOINTS.channels]: [channelReply('A')], [ENDPOINTS.revoke]: [json(200, {})] } });
    await signIn(f);
    const result = await f.account.signOut();
    assert.equal(result.revoked, true); assert.equal(result.state, 'signed-out');
    const [revoke] = f.google.to(ENDPOINTS.revoke);
    assert.equal(revoke.init.method, 'POST'); assert.deepEqual(revoke.form, { token: REFRESH });
    assert.ok(!revoke.url.includes(REFRESH), 'token in the body, not the URL');
    assert.equal(f.data[KEY], undefined); assert.equal(f.account.access, null);

    const offline = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply()], [ENDPOINTS.channels]: [channelReply('A')], [ENDPOINTS.revoke]: () => { throw new TypeError('offline'); } } });
    await signIn(offline);
    const local = await offline.account.signOut();
    assert.equal(local.revoked, false); assert.equal(local.state, 'signed-out'); assert.equal(offline.data[KEY], undefined);
    assert.ok(offline.logs.some(([, code]) => code === 'revoke-failed'));
});

test('subscriptions are paged, de-duplicated, sorted and reduced to id and title', async () => {
    const item = (n, title, extra = {}) => ({ kind: 'youtube#subscription', id: `sub-${n}`, snippet: { title, description: 'private-ish text', thumbnails: {}, resourceId: { kind: 'youtube#channel', channelId: channelId(n) }, ...extra } });
    const pages = { '': { items: [item(1, 'Zebra Facts'), item(2, 'apple Garden')], nextPageToken: 'PAGE2' }, PAGE2: { items: [item(3, 'Mango‮ Kitchen\n'), item(1, 'Zebra Facts'), { snippet: { resourceId: { kind: 'youtube#playlist', playlistId: 'PL1' } } }, item(4, ''), { snippet: { title: 'bad', resourceId: { kind: 'youtube#channel', channelId: 'not-a-channel' } } }] } };
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply()], [ENDPOINTS.channels]: [channelReply('A')], [ENDPOINTS.subscriptions]: ({ query }) => json(200, pages[query.pageToken || '']) } });
    await signIn(f);
    const result = await f.account.subscriptions();
    assert.deepEqual(result, { truncated: false, channels: [{ id: channelId(2), title: 'apple Garden' }, { id: channelId(3), title: 'Mango Kitchen' }, { id: channelId(4), title: 'Unnamed channel' }, { id: channelId(1), title: 'Zebra Facts' }] });
    const calls = f.google.to(ENDPOINTS.subscriptions);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].query, { part: 'snippet', mine: 'true', maxResults: '50', order: 'alphabetical' });
    assert.equal(calls[1].query.pageToken, 'PAGE2');
    assert.equal(calls[0].init.headers.Authorization, `Bearer ${ACCESS}`);
    assertNoSecrets(result, 'subscriptions');
});

test('subscriptions stop at the cap and say so', async () => {
    let page = 0;
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply()], [ENDPOINTS.channels]: [channelReply('A')], [ENDPOINTS.subscriptions]: () => { const start = page++ * 50; return json(200, { items: Array.from({ length: 50 }, (_, i) => ({ snippet: { title: `Channel ${start + i}`, resourceId: { kind: 'youtube#channel', channelId: channelId(start + i) } } })), nextPageToken: `P${page}` }); } } });
    await signIn(f);
    const result = await f.account.subscriptions();
    assert.equal(result.channels.length, MAX_CHANNELS); assert.equal(result.truncated, true);
    assert.equal(f.google.to(ENDPOINTS.subscriptions).length, MAX_CHANNELS / 50);
});

test('malformed subscription pages are refused', async () => {
    for (const body of [{ items: 'nope' }, { items: [], nextPageToken: 'bad token!' }, { items: Array.from({ length: 51 }, () => ({})) }, null, []]) {
        const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply()], [ENDPOINTS.channels]: [channelReply('A')], [ENDPOINTS.subscriptions]: [json(200, body)] } });
        await signIn(f);
        await assert.rejects(f.account.subscriptions(), e => e.code === 'bad-response', JSON.stringify(body));
        assert.equal(f.account.fetching, false);
    }
    const huge = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply()], [ENDPOINTS.channels]: [channelReply('A')], [ENDPOINTS.subscriptions]: [new Response('{"items":[' + '"x",'.repeat(200000) + '"x"]}', { status: 200 })] } });
    await signIn(huge);
    await assert.rejects(huge.account.subscriptions(), e => e.code === 'bad-response');
});

test('a 401 from YouTube is retried once with a fresh token; 403 is reported plainly', async () => {
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply(), json(200, { access_token: 'fixture-access-2', expires_in: 3599 })], [ENDPOINTS.channels]: [channelReply('A')], [ENDPOINTS.subscriptions]: [json(401, { error: { code: 401 } }), json(200, { items: [] })] } });
    await signIn(f);
    assert.deepEqual(await f.account.subscriptions(), { channels: [], truncated: false });
    const calls = f.google.to(ENDPOINTS.subscriptions);
    assert.equal(calls[1].init.headers.Authorization, 'Bearer fixture-access-2');
    const denied = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply()], [ENDPOINTS.channels]: [channelReply('A')], [ENDPOINTS.subscriptions]: [json(403, { error: { message: 'quotaExceeded' } })] } });
    await signIn(denied);
    await assert.rejects(denied.account.subscriptions(), e => e.code === 'refused' && !e.message.includes('quota'));
    const signedOut = fixture();
    await assert.rejects(signedOut.account.subscriptions(), e => e.code === 'signed-out');
});

test('no token, device code or client secret ever reaches Settings or the log', async () => {
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [pending(), tokenReply(), json(200, { access_token: 'fixture-access-2', expires_in: 3599 })], [ENDPOINTS.channels]: [channelReply('Ben Weeks')], [ENDPOINTS.subscriptions]: [json(200, { items: [] })], [ENDPOINTS.revoke]: [json(200, {})] } });
    const seen = [await f.account.startSignIn()];
    await f.account.polling;
    seen.push(f.account.status(), await f.account.subscriptions(), await f.account.signOut(), f.account.status());
    assertNoSecrets(seen, 'Settings results'); assertNoSecrets(f.changes, 'pushed status'); assertNoSecrets(f.logs, 'log');
    for (const status of [...f.changes, ...seen.filter(s => s.state)]) assert.deepEqual(Object.keys(status).filter(k => !['state', 'secureStorage', 'name', 'message', 'messageCode', 'code', 'url', 'expiresAt', 'revoked'].includes(k)), []);
    for (const [event, code] of f.logs) { assert.match(event, /^google\.[a-z]+$/); assert.match(code, /^[a-z0-9-]+$/); }
    // The renderer bridge offers only the status/channel calls; nothing returns a token.
    const preload = fs.readFileSync(path.join(__dirname, '../../preload.js'), 'utf8');
    const bridged = [...preload.matchAll(/ipcRenderer\.invoke\('(google-[a-z-]+)'/g)].map(m => m[1]).sort();
    assert.deepEqual(bridged, ['google-cancel', 'google-follow-channels', 'google-followed-channels', 'google-sign-in', 'google-sign-out', 'google-status', 'google-subscriptions']);
});

test('first names come from the channel title; email-like titles are not shown', () => {
    assert.equal(firstName('Ben Weeks'), 'Ben');
    assert.equal(firstName('  ‮Ada\n Lovelace'), 'Ada');
    assert.equal(firstName('someone@example.com'), null);
    assert.equal(firstName(''), null); assert.equal(firstName(42), null);
});

test('choosing channels writes the YouTube announcer list: adds, keeps, removes, leaves others alone', () => {
    const data = {}, store = { get: key => data[key], set: (key, value) => { data[key] = structuredClone(value); } };
    let clock = 5000;
    const channels = new FollowedChannels({ store, now: () => clock });
    assert.deepEqual(channels.list(), []);
    // Followed before: one added another way (not in the subscriptions), one turned off, one to be removed.
    data.youtubeChannels = [{ id: channelId(90), name: 'Added by hand', enabled: true, addedAt: 1 }, { id: channelId(1), name: 'Old name', enabled: false, addedAt: 2 }, { id: channelId(2), name: 'Unticked', enabled: true, addedAt: 3 }, { id: 'junk' }];
    data.youtubeSeen = { [channelId(2)]: ['v1'], [channelId(90)]: ['v2'] };
    const shown = [{ id: channelId(1), title: 'One' }, { id: channelId(2), title: 'Two' }, { id: channelId(3), title: ' Three\u0000 ' }];
    const result = channels.choose(shown, [channelId(1), channelId(3), channelId(3)]);
    assert.deepEqual(result, [{ id: channelId(90), name: 'Added by hand', enabled: true }, { id: channelId(1), name: 'Old name', enabled: false }, { id: channelId(3), name: 'Three', enabled: true }], 'a ticked channel switched off in the announcer stays off');
    assert.equal(data.youtubeChannels.find(c => c.id === channelId(1)).addedAt, 2, 'an existing channel keeps when it was added');
    assert.equal(data.youtubeChannels.find(c => c.id === channelId(3)).addedAt, 5000, 'a new one starts now, so older videos are not announced');
    assert.deepEqual(data.youtubeSeen, { [channelId(90)]: ['v2'] });
    for (const [s, t] of [['x', []], [shown, 'x'], [shown, ['nope']], [shown, [channelId(4)]], [[{ id: 'bad', title: 'A' }], []], [[null], []]]) assert.throws(() => channels.choose(s, t));
    const many = Array.from({ length: MAX_FOLLOWED + 1 }, (_, i) => ({ id: channelId(100 + i), title: `C${i}` }));
    assert.throws(() => channels.choose(many, many.map(c => c.id)), /up to 30/);
    assert.throws(() => validateIds(Array.from({ length: 501 }, (_, i) => channelId(i))));
    data.youtubeChannels = 'corrupt';
    assert.deepEqual(channels.list(), []);
});

test('sign out during a token refresh stays signed out: the late reply is dropped', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    let grants = 0;
    const f = fixture({ routes: {
        [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.channels]: [channelReply('A')], [ENDPOINTS.revoke]: [json(200, {})],
        [ENDPOINTS.token]: async ({ form }) => {
            if (form.grant_type !== 'refresh_token') { grants++; return tokenReply(); }
            await gate;
            return json(200, { access_token: 'fixture-access-2', expires_in: 3599, refresh_token: 'fixture-refresh-2' });
        }
    } });
    await signIn(f);
    const refreshing = f.account.accessToken({ force: true });
    const out = await f.account.signOut();
    assert.equal(out.state, 'signed-out');
    release();
    await assert.rejects(refreshing, e => e.code === 'signed-out');
    assert.equal(f.account.access, null, 'no token back in memory');
    assert.equal(f.data[KEY], undefined, 'googleAccount not written back');
    assert.equal(f.account.status().state, 'signed-out');
    await new Promise(resolve => setImmediate(resolve));
    const revoked = f.google.to(ENDPOINTS.revoke).map(r => r.form.token);
    assert.deepEqual(revoked.sort(), [REFRESH, 'fixture-refresh-2'].sort(), 'the rotated token from the late reply is revoked too');
    assert.ok(f.logs.some(([, code]) => code === 'discarded'));
    assert.equal(grants, 1);
});

test('only one sign-in runs: parallel starts share one code, and a replaced flow cannot end the new one', async () => {
    const parallel = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [pending(), tokenReply()], [ENDPOINTS.channels]: [channelReply('A')] } });
    const [a, b] = await Promise.all([parallel.account.startSignIn(), parallel.account.startSignIn()]);
    assert.deepEqual(a, b);
    assert.equal(parallel.google.to(ENDPOINTS.deviceCode).length, 1);
    await parallel.account.polling;
    assert.equal(parallel.account.status().state, 'signed-in');

    // Flow A is still waiting on Google when B starts. A's reply ("expired") arrives after B has
    // signed in: it must not clear B or show "ran out of time".
    let releaseA;
    const gateA = new Promise(resolve => { releaseA = resolve; });
    const f = fixture({ routes: {
        [ENDPOINTS.deviceCode]: [deviceReply({ device_code: 'device-A', user_code: 'AAAA-AAAA' }), deviceReply({ device_code: 'device-B', user_code: 'BBBB-BBBB' })],
        [ENDPOINTS.channels]: [channelReply('B')],
        [ENDPOINTS.token]: async ({ form }) => { if (form.device_code === 'device-A') { await gateA; return json(400, { error: 'expired_token' }); } return tokenReply(); }
    } });
    await f.account.startSignIn();
    const pollA = f.account.polling;
    const second = await f.account.startSignIn();
    assert.equal(second.code, 'BBBB-BBBB');
    await f.account.polling;
    releaseA(); await pollA;
    const status = f.account.status();
    assert.equal(status.state, 'signed-in'); assert.equal(status.message, null);
});

test('cancelling while Google says yes revokes the grant it would have left behind', async () => {
    let account;
    const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.revoke]: [json(200, {})], [ENDPOINTS.token]: () => { account.cancelSignIn(); return tokenReply(); } } });
    account = f.account;
    await signIn(f);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.account.status().state, 'signed-out'); assert.equal(f.data[KEY], undefined); assert.equal(f.account.access, null);
    assert.deepEqual(f.google.to(ENDPOINTS.revoke).map(r => r.form.token), [REFRESH]);
});

test('a 403 because the YouTube Data API is off says so', async () => {
    for (const body of [{ error: { code: 403, errors: [{ reason: 'accessNotConfigured' }] } }, { error: { code: 403, status: 'PERMISSION_DENIED', details: [{ reason: 'SERVICE_DISABLED' }] } }]) {
        const f = fixture({ routes: { [ENDPOINTS.deviceCode]: [deviceReply()], [ENDPOINTS.token]: [tokenReply()], [ENDPOINTS.channels]: [channelReply('A')], [ENDPOINTS.subscriptions]: [json(403, body)] } });
        await signIn(f);
        await assert.rejects(f.account.subscriptions(), e => e.code === 'api-disabled' && /isn't turned on/.test(e.message));
    }
});

// The announcer (#147, lib/media-announcements.js) speaks stored names as they are: they must be
// cleaned the same way before they are stored.
const TITLES = ['Chan *One* <b>x</b> `tick` ', 'Ｆｕｌｌ ｗｉｄｔｈ', 'Show⁦X⁩', 'Line\nbreak\tand\u0000nul', 'Privateuse', 'bidi ‮evil‬', 'a_b#c|d\\e{f}[g]~h^i$j', 'x'.repeat(120), `${'word '.repeat(30)}end`, 'Tidy, ends (', '', '   ', 'Ada‍Lovelace', 'Café ☕ Club'];
test('channel names are cleaned exactly as the announcer cleans titles', () => {
    assert.equal(cleanTitle('Chan *One* <b>x</b> `tick` '), 'Chan One x tick');
    assert.equal(cleanTitle('Ｆｕｌｌ ｗｉｄｔｈ'), 'Full width');
    assert.equal(cleanTitle('Show⁦X⁩'), 'ShowX');
    assert.equal(cleanTitle('Privateuse'), 'Private use');
    assert.ok([...cleanTitle('x'.repeat(120))].length <= 80);
    assert.equal(cleanTitle(42), '');
    const data = {}, store = { get: key => data[key], set: (key, value) => { data[key] = value; } };
    new FollowedChannels({ store, now: () => 1 }).choose([{ id: channelId(1), title: 'Chan *One* <b>x</b> `tick` ' }], [channelId(1)]);
    assert.equal(data.youtubeChannels[0].name, 'Chan One x tick');
});
const announcer = path.join(__dirname, '../../lib/media-announcements.js');
test('parity with the announcer cleanTitle (once #147 is on this branch)', { skip: !fs.existsSync(announcer) && 'lib/media-announcements.js not here yet' }, () => {
    const theirs = require(announcer).cleanTitle;
    for (const title of TITLES) assert.equal(cleanTitle(title), theirs(title), JSON.stringify(title));
});
