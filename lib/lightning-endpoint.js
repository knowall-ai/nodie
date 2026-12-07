/**
 * Unmute mode's way to lightning_summary: a Unix socket in a private folder that is mounted into the
 * voice service container (compose.lightning.yml), served by Nodie's main process. Never a network
 * port, so nothing outside this computer can reach it.
 *
 *   POST /lightning_summary  { topic, period?, turn: { utterance, at } }
 *   Authorization: Bearer <token>
 *
 * The token is 32 random bytes made at each start and written to `token` beside the socket (folder
 * 0700, file 0600); it is never logged and is compared in constant time. The bridge
 * (unmute-service/lightning-readonly.cjs) reads it for every call, so restarting Nodie needs no
 * change to the voice service.
 *
 * Nodie, not the container, decides who hears amounts: `context(turn)` gives this turn's speakers
 * from Nodie's own recognition of the question's own audio (lib/lightning.js turnAudioVoices) and whether it came from
 * her desktop window; lib/lightning.js does the rest. The turn must be fresh (30 s), as for every
 * bridge. Replies are JSON; errors carry fixed codes only.
 */
const fs = require('node:fs/promises');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const net = require('node:net');
const { SOCKET, TOKEN } = require('../unmute-service/lightning-tool.cjs');

const MAX_BODY = 4096, MAX_TURN_AGE_MS = 30000, DEADLINE_MS = 7500;
const uid = () => typeof process.getuid === 'function' ? process.getuid() : null;

async function prepareDirectory(dir) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(dir);
    if (!stat.isDirectory() || (uid() !== null && stat.uid !== uid())) throw new Error('Lightning folder is not ours');
    await fs.chmod(dir, 0o700);
}
/** Remove a stale socket left by a crash; refuse a live one or anything that is not our socket. */
async function removeStale(file) {
    let stat;
    try { stat = await fs.lstat(file); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!stat.isSocket() || (uid() !== null && stat.uid !== uid())) throw new Error('Lightning socket path is not ours');
    const live = await new Promise(resolve => {
        const probe = net.createConnection({ path: file });
        const done = value => { probe.destroy(); resolve(value); };
        probe.once('connect', () => done(true)); probe.once('error', () => done(false));
        setTimeout(() => done(false), 500).unref();
    });
    if (live) throw Object.assign(new Error('Lightning socket is already in use'), { code: 'EADDRINUSE' });
    await fs.unlink(file);
}
const sameToken = (given, token) => {
    const a = Buffer.from(String(given)), b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/**
 * dir: the shared private folder. lightning: lib/lightning.js createLightning (or lightningFor).
 * context(turn) → { desktop, recognised, voices } for that turn. logger: { write } (codes only).
 * onAnswer(): after an answer with figures (lib/lightning-transcript.js keeps the reply out of the saved transcript).
 */
class LightningEndpoint {
    constructor({ dir, lightning, context, logger, onAnswer = () => {}, now = Date.now }) { Object.assign(this, { dir, lightning, context, logger, onAnswer, now }); this.server = null; this.token = null; }
    log(event, fields) { try { this.logger?.write?.('info', `lightning.endpoint-${event}`, fields); } catch { /* never breaks a call */ } }
    async start() {
        if (this.server) return;
        await prepareDirectory(this.dir);
        const socket = path.join(this.dir, SOCKET), tokenFile = path.join(this.dir, TOKEN);
        // Refuses a live socket (another Nodie owns it): nothing of that instance's is touched.
        await removeStale(socket);
        const server = http.createServer({ maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => { this.handle(req, res).catch(() => this.reply(res, 500, { status: 'unavailable' })); });
        server.maxConnections = 4;
        // Listen first: only once the socket is ours is the token written, so a start that loses a race
        // never replaces another instance's token.
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, () => { server.off('error', reject); resolve(); }); });
        let socketIno = null;
        try {
            socketIno = (await fs.lstat(socket)).ino;
            await fs.chmod(socket, 0o600);
            const token = crypto.randomBytes(32).toString('hex');
            // Written to a new file then renamed: the bridge never reads half a token.
            const temp = `${tokenFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
            await fs.writeFile(temp, token + '\n', { mode: 0o600, flag: 'wx' });
            await fs.chmod(temp, 0o600);
            await fs.rename(temp, tokenFile);
            this.server = server; this.token = token; this.socketIno = socketIno;
        } catch (error) {
            // Our socket, but no token: close it and remove only what this start created.
            await new Promise(resolve => server.close(() => resolve()));
            if (socketIno !== null) await this.removeOwnSocket(socket, socketIno);
            throw error;
        }
        this.log('listening', { state: 'ok' });
    }
    /** Remove the socket only if it is still the one this endpoint bound (same inode). */
    async removeOwnSocket(socket, ino) {
        try { const stat = await fs.lstat(socket); if (stat.isSocket() && stat.ino === ino) await fs.unlink(socket); } catch { /* gone already */ }
    }
    /**
     * Stops serving and removes only the files this endpoint created: nothing if it never started
     * (another instance owns the socket, or local voice stops it before it ran); the token only while
     * it still holds this endpoint's token, the socket only while it is the one this endpoint bound.
     */
    async stop() {
        const server = this.server, token = this.token, ino = this.socketIno;
        this.server = null; this.token = null; this.socketIno = null;
        if (!server) return;
        await new Promise(resolve => server.close(() => resolve()));
        const tokenFile = path.join(this.dir, TOKEN);
        try { if ((await fs.readFile(tokenFile, 'utf8')).trim() === token) await fs.unlink(tokenFile); } catch { /* gone already */ }
        await this.removeOwnSocket(path.join(this.dir, SOCKET), ino);
    }
    reply(res, status, body) {
        if (res.headersSent) return;
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
    }
    async handle(req, res) {
        const auth = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
        if (!this.token || !auth || !sameToken(auth[1], this.token)) { this.log('refused', { code: 'token' }); req.resume(); return this.reply(res, 401, { status: 'refused' }); }
        if (req.method !== 'POST' || req.url !== '/lightning_summary') { req.resume(); return this.reply(res, 404, { status: 'invalid' }); }
        const chunks = []; let size = 0;
        for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) return this.reply(res, 413, { status: 'invalid' }); chunks.push(chunk); }
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return this.reply(res, 400, { status: 'invalid' }); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return this.reply(res, 400, { status: 'invalid' });
        const { turn, ...args } = body;
        // The backend's own genuine turn, fresh, as for every bridge; never anything the model wrote.
        const fresh = turn && typeof turn.utterance === 'string' && turn.utterance.trim() && turn.utterance.length <= 2000 && Number.isFinite(turn.at) && Math.abs(this.now() - turn.at * 1000) <= MAX_TURN_AGE_MS;
        let who = { desktop: false, recognised: false, voices: [] };
        if (fresh) { try { who = { ...who, ...await this.context(turn) }; } catch { /* nobody recognised */ } }
        const result = await this.lightning.call('lightning_summary', args, { turn: fresh ? turn : null, desktop: who.desktop === true, recognised: who.recognised === true, voices: Array.isArray(who.voices) ? who.voices : [], signal: AbortSignal.timeout(DEADLINE_MS) });
        // An answer with figures: the reply that follows is not kept in the saved transcript.
        if (result?.status === 'ok') { try { this.onAnswer(); } catch { /* never breaks a call */ } }
        return this.reply(res, 200, result);
    }
}

module.exports = { LightningEndpoint };
