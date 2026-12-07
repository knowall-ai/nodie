/**
 * One tool definition, two transports: the Unmute MCP stdio bridge and local voice (in-process,
 * Ollama function format) both serve the same tool host, so the two voice modes cannot drift.
 *
 * defineTool declares what a tool is (name, description, input schema) and its policy:
 *   effect: 'read' | 'write'     a write tool needs a fresh genuine turn and declares `intent`:
 *     { instruction, proposal(args, ctx) }  the host runs intentGatedWrite before the handler, or
 *     { custom: 'why' }                     the integration must resolve its target first and runs
 *                                           the same check itself (Home Assistant: ctx.authorize)
 *   sensitivity: 'public' | 'household' | 'private'
 *                                 a host serves only the levels it allows (default public and
 *                                 household): a 'private' tool needs a host that opted in
 *   rateLimit: { max, perMs }     at most `max` calls in `perMs` (the host's rate store)
 * The input schema is a closed object whose properties use the subset validateArgs enforces
 * (string: minLength, maxLength, enum, pattern; integer/number: minimum, maximum, enum; boolean),
 * so a schema the host could not check fails at definition instead of passing anything at runtime.
 * createToolHost wraps a set of tools with a per-call deadline below Unmute's 10 s tool timeout,
 * argument normalising and strict validation, and the untrusted envelope.
 */
const fs = require('node:fs');
const { deadline: makeDeadline, KitError } = require('./safe-fetch.cjs');
const { envelope } = require('./untrusted.cjs');
const { intentGatedWrite } = require('./intent.cjs');

const EFFECTS = new Set(['read', 'write']);
const SENSITIVITY = ['public', 'household', 'private'];
const NAME = /^[a-z][a-z0-9_]{1,63}$/;
// Unmute kills a tool after 10 s, and the bridge process needs time to start: stay well under.
const DEFAULT_DEADLINE_MS = 8000;
const KEYWORDS = {
    string: ['type', 'description', 'minLength', 'maxLength', 'enum', 'pattern'],
    integer: ['type', 'description', 'minimum', 'maximum', 'enum'],
    number: ['type', 'description', 'minimum', 'maximum', 'enum'],
    boolean: ['type', 'description']
};
const NOT_CONFIRMED = 'The change was not confirmed; do not say it happened.';

/** Throws unless `schema` is a closed object schema that validateArgs fully enforces. */
function checkSchema(name, schema) {
    const fail = message => { throw new TypeError(`${name}: ${message}`); };
    if (!schema || schema.type !== 'object' || schema.additionalProperties !== false) fail('inputSchema must be a closed object schema');
    for (const key of Object.keys(schema)) if (!['type', 'properties', 'additionalProperties', 'required', 'description'].includes(key)) fail(`inputSchema keyword ${key} is not supported`);
    const props = schema.properties || {};
    for (const [key, rule] of Object.entries(props)) {
        const allowed = KEYWORDS[rule?.type];
        if (!allowed) fail(`${key}: type must be string, integer, number or boolean`);
        for (const keyword of Object.keys(rule)) if (!allowed.includes(keyword)) fail(`${key}: keyword ${keyword} is not supported for ${rule.type}`);
        if (rule.enum !== undefined && (!Array.isArray(rule.enum) || !rule.enum.length || !rule.enum.every(v => typeof v === (rule.type === 'string' ? 'string' : 'number')))) fail(`${key}: enum must list ${rule.type} values`);
        if (rule.pattern !== undefined) { try { new RegExp(rule.pattern, 'u'); } catch { fail(`${key}: pattern is not a valid regular expression`); } }
    }
    for (const key of schema.required || []) if (!Object.hasOwn(props, key)) fail(`required ${key} is not a property`);
}

function defineTool(spec) {
    const { name, description, inputSchema, effect, sensitivity, handler, normalise, maxChars, intent, rateLimit } = spec || {};
    if (!NAME.test(name || '')) throw new TypeError('tool name must be snake_case');
    if (typeof description !== 'string' || !description.trim()) throw new TypeError(`${name}: description required`);
    checkSchema(name, inputSchema);
    if (!EFFECTS.has(effect)) throw new TypeError(`${name}: effect must be read or write`);
    if (!SENSITIVITY.includes(sensitivity)) throw new TypeError(`${name}: sensitivity must be public, household or private`);
    if (handler !== undefined && typeof handler !== 'function') throw new TypeError(`${name}: handler must be a function`);
    if (effect === 'write') {
        const gated = intent && typeof intent.instruction === 'string' && intent.instruction.trim() && typeof intent.proposal === 'function';
        const custom = intent && typeof intent.custom === 'string' && intent.custom.trim();
        if (!gated && !custom) throw new TypeError(`${name}: a write tool declares intent { instruction, proposal } or { custom: 'why' }`);
    } else if (intent) throw new TypeError(`${name}: only write tools declare intent`);
    if (rateLimit !== undefined && !(Number.isInteger(rateLimit?.max) && rateLimit.max > 0 && Number.isInteger(rateLimit?.perMs) && rateLimit.perMs > 0)) throw new TypeError(`${name}: rateLimit is { max, perMs }`);
    return Object.freeze({ name, description, inputSchema, effect, sensitivity, ...(handler ? { handler } : {}), ...(normalise ? { normalise } : {}), ...(maxChars ? { maxChars } : {}), ...(intent ? { intent } : {}), ...(rateLimit ? { rateLimit } : {}) });
}

/** Call times per tool, in memory (local voice: one long-lived process). */
function memoryRateStore() {
    const calls = new Map();
    return { take(name, { max, perMs }, now = Date.now()) {
        const recent = (calls.get(name) || []).filter(at => now - at < perMs);
        if (recent.length >= max) { calls.set(name, recent); return false; }
        recent.push(now); calls.set(name, recent); return true;
    } };
}
/**
 * Call times per tool in a small private file (a bridge is a new process for every call). The
 * read → check → write is done under an exclusive lock file (O_EXCL), so two bridges started at
 * the same moment cannot both pass; the new state is written to a temporary file and renamed into
 * place. A lock older than LOCK_STALE_MS (a crashed bridge) is taken over. Fails closed: an
 * unreadable or unwritable file, or a lock not won within LOCK_WAIT_MS, refuses the call.
 */
const LOCK_WAIT_MS = 300, LOCK_STALE_MS = 5000;
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function withFileLock(file, action) {
    const lock = `${file}.lock`, until = Date.now() + LOCK_WAIT_MS;
    let fd = null;
    while (fd === null) {
        try { fd = fs.openSync(lock, 'wx', 0o600); }
        catch (error) {
            if (error.code !== 'EEXIST') return false;
            try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lock); continue; } } catch { continue; }
            if (Date.now() >= until) return false;
            pause(5);
        }
    }
    try { return action(); }
    finally { try { fs.closeSync(fd); } catch { /* closed */ } try { fs.unlinkSync(lock); } catch { /* gone */ } }
}
function fileRateStore(file) {
    return { take(name, { max, perMs }, now = Date.now()) {
        return withFileLock(file, () => {
            let data = {};
            try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') return false; }
            if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
            const recent = (Array.isArray(data[name]) ? data[name] : []).filter(at => Number.isFinite(at) && now - at < perMs);
            if (recent.length >= max) return false;
            data[name] = [...recent, now];
            const temp = `${file}.${process.pid}.tmp`;
            try { fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 }); fs.renameSync(temp, file); }
            catch { try { fs.unlinkSync(temp); } catch { /* none */ } return false; }
            return true;
        }) === true;
    } };
}

/**
 * Small-model tolerances before strict validation: drop null and blank values, turn numeric
 * strings into numbers for integer/number properties and "true"/"false" into booleans.
 * Returns a null-prototype object so a "__proto__" key stays an own key that validation rejects.
 */
function normaliseArgs(schema, args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
    const props = schema?.properties || {};
    const out = Object.create(null);
    for (const [key, value] of Object.entries(args)) {
        if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) continue;
        const type = Object.hasOwn(props, key) ? props[key].type : undefined;
        if ((type === 'integer' || type === 'number') && typeof value === 'string' && /^-?\d{1,9}(\.\d{1,3})?$/.test(value.trim())) out[key] = Number(value.trim());
        else if (type === 'boolean' && (value === 'true' || value === 'false')) out[key] = value === 'true';
        else out[key] = value;
    }
    return out;
}

/** Strict validation against the tool's JSON schema subset; unknown and inherited keys are rejected. */
function validateArgs(schema, args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
    const props = schema.properties || {};
    for (const key of Reflect.ownKeys(args)) {
        if (typeof key !== 'string' || !Object.hasOwn(props, key)) return false;
        const rule = props[key], value = args[key];
        if (rule.type === 'integer' && (!Number.isInteger(value) || (rule.minimum !== undefined && value < rule.minimum) || (rule.maximum !== undefined && value > rule.maximum))) return false;
        if (rule.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value) || (rule.minimum !== undefined && value < rule.minimum) || (rule.maximum !== undefined && value > rule.maximum))) return false;
        if (rule.type === 'boolean' && typeof value !== 'boolean') return false;
        if (rule.type === 'string') {
            if (typeof value !== 'string' || !value.trim() || value.length > (rule.maxLength || 100) || value.length < (rule.minLength || 0)) return false;
            if (rule.pattern !== undefined && !new RegExp(rule.pattern, 'u').test(value)) return false;
        }
        if (!['string', 'integer', 'number', 'boolean'].includes(rule.type)) return false;
        if (rule.enum && !rule.enum.includes(value)) return false;
    }
    for (const key of schema.required || []) if (!Object.hasOwn(args, key)) return false;
    return true;
}

const mcpTool = tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
const localTool = tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } });

/**
 * createToolHost({ id, tools, source, context, call, trust, maxChars, deadlineMs, timeoutResult,
 *                  sensitivity, intent, rateStore })
 *   tools: defineTool() results
 *   source: the envelope's source (default id); results cannot set it
 *   context(ctx): optional, extends the per-call context handed to handlers ({ deadline, signal, turn })
 *   call(name, args, ctx): for integrations that dispatch themselves (validation is theirs; the
 *     envelope and the host's policy still apply)
 *   timeoutResult(tool): the result when the deadline passes (keep the integration's own wording)
 *   sensitivity: the levels this host serves (default ['public', 'household'])
 *   intent: { settings, check, fetchImpl } for gated write tools (settings: intentSettings())
 *   rateStore: memoryRateStore() (default) or fileRateStore(file) in a bridge
 * host.call(name, args, { signal, turn, ...extra }) always resolves to a result object (extra options
 * reach the handler context); it never throws, except when the caller's own signal aborted.
 */
function createToolHost({ id, tools, source, context, call, trust, maxChars = 2400, deadlineMs = DEFAULT_DEADLINE_MS, timeoutResult, sensitivity = ['public', 'household'], intent = {}, rateStore = memoryRateStore() } = {}) {
    if (!id) throw new TypeError('tool host needs an id');
    const byName = new Map(tools.map(tool => [tool.name, tool]));
    for (const tool of tools) if (call && !tool.handler && tool.effect === 'write' && !tool.intent?.custom) throw new TypeError(`${tool.name}: a self-dispatched write tool declares intent { custom }`);
    const wrap = (result, tool) => envelope(result, { source: source || id, ...(trust ? { trust } : {}), maxChars: tool?.maxChars || maxChars });
    const failed = (tool, reason) => ({ status: 'unavailable', reason, ...(tool.effect === 'write' ? { note: NOT_CONFIRMED } : {}) });
    async function run(name, rawArgs, { signal, turn, ...extra } = {}) {
        if (signal?.aborted) throw new KitError('aborted');
        const tool = byName.get(name);
        if (!tool) return wrap({ status: 'invalid', reason: 'Unknown tool.' });
        if (!sensitivity.includes(tool.sensitivity)) return wrap({ status: 'not-allowed', reason: 'This information is not shared here.' }, tool);
        if (tool.effect === 'write' && (!turn || typeof turn.utterance !== 'string' || !turn.utterance.trim())) {
            return wrap({ status: 'not-authorized', reason: 'There is no current spoken request to act on, so nothing was changed.' }, tool);
        }
        if (tool.rateLimit && !rateStore.take(tool.name, tool.rateLimit)) return wrap({ status: 'rate-limited', reason: 'Asked too often; try again shortly.', ...(tool.effect === 'write' ? { note: NOT_CONFIRMED } : {}) }, tool);
        const dl = makeDeadline(deadlineMs, signal);
        try {
            const ctx = { ...extra, deadline: dl, signal: dl.signal, turn: turn || null };
            if (context) Object.assign(ctx, await context(ctx));
            const work = (async () => {
                if (call && !tool.handler) return wrap(await call(name, rawArgs ?? {}, ctx), tool);
                const args = (tool.normalise || (a => normaliseArgs(tool.inputSchema, a)))(rawArgs ?? {});
                if (!validateArgs(tool.inputSchema, args)) return wrap({ status: 'invalid', reason: 'Invalid arguments.' }, tool);
                if (tool.effect === 'write' && !tool.intent.custom) {
                    // The host runs the gate, so a write handler cannot leave it out.
                    const gate = await intentGatedWrite({ turn: ctx.turn, instruction: tool.intent.instruction, proposal: tool.intent.proposal(args, ctx), settings: intent.settings || {}, deadline: dl, ...(intent.check ? { check: intent.check } : {}), ...(intent.fetchImpl ? { fetchImpl: intent.fetchImpl } : {}), write: () => tool.handler(args, ctx) });
                    if (!gate.allowed) return wrap({ status: 'not-authorized', code: gate.code, reason: 'The request could not be confirmed as yours, so nothing was changed.' }, tool);
                    return wrap(gate.result, tool);
                }
                return wrap(await tool.handler(args, ctx), tool);
            })();
            const expired = new Promise(resolve => { if (dl.signal.aborted) resolve('expired'); else dl.signal.addEventListener('abort', () => resolve('expired'), { once: true }); });
            const result = await Promise.race([work, expired]);
            if (result === 'expired') {
                work.catch(() => {});
                if (signal?.aborted) throw new KitError('aborted');
                return wrap(timeoutResult ? timeoutResult(tool) : failed(tool, 'The service took too long to answer.'), tool);
            }
            return result;
        } catch (error) {
            if (signal?.aborted) throw error;
            return wrap(failed(tool, 'The service could not be reached.'), tool);
        } finally { dl.cancel(); }
    }
    return {
        id,
        definitions: tools,
        tools: tools.map(mcpTool),
        localTools: tools.map(localTool),
        handles: name => byName.has(name),
        call: run
    };
}

/**
 * The MCP stdio shell around a tool host (replaces each bridge's hand-written one).
 * options.turn(): the authorising turn for this call (currentTurn() in the Unmute container).
 * options.tools(): the tools to list, when that depends on configuration.
 */
function createMcpServer(host, { name = `nodie-${host.id}`, version = '1.0.0', turn = () => null, tools, isError = result => result?.status === 'invalid' } = {}) {
    const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
    const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
    const server = new Server({ name, version }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: tools ? tools() : host.tools }));
    server.setRequestHandler(CallToolRequestSchema, async request => {
        let result;
        try { result = await host.call(request.params.name, request.params.arguments ?? {}, { turn: turn() }); }
        catch { result = { source: host.id, status: 'unavailable', reason: 'The service could not be reached.' }; }
        return { ...(isError(result) ? { isError: true } : {}), content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }] };
    });
    return server;
}

/** Connect a server to stdio and exit cleanly when Unmute closes the pipe or stops the process. */
async function serveStdio(server, { label = 'Nodie bridge' } = {}) {
    const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
    const close = () => process.exit(0);
    process.on('SIGTERM', close); process.on('SIGINT', close); process.stdin.on('end', close);
    try { await server.connect(new StdioServerTransport()); }
    catch { process.stderr.write(`${label} failed\n`); process.exitCode = 1; }
}

module.exports = { defineTool, checkSchema, normaliseArgs, validateArgs, mcpTool, localTool, createToolHost, createMcpServer, serveStdio, memoryRateStore, fileRateStore, DEFAULT_DEADLINE_MS };
