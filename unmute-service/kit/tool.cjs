/**
 * One tool definition, two transports: the Unmute MCP stdio bridge and local voice (in-process,
 * Ollama function format) both serve the same tool host, so the two voice modes cannot drift.
 *
 * defineTool declares what a tool is (name, description, input schema) and its policy:
 *   effect: 'read' | 'write'                 write tools need a fresh genuine turn (enforced here)
 *   sensitivity: 'public' | 'household' | 'private'
 * createToolHost wraps a set of tools with a per-call deadline below Unmute's 10 s tool timeout,
 * argument normalising and strict validation, and the untrusted envelope.
 */
const { deadline: makeDeadline, KitError } = require('./safe-fetch.cjs');
const { envelope } = require('./untrusted.cjs');

const EFFECTS = new Set(['read', 'write']);
const SENSITIVITY = new Set(['public', 'household', 'private']);
const NAME = /^[a-z][a-z0-9_]{1,63}$/;
// Unmute kills a tool after 10 s, and the bridge process needs time to start: stay well under.
const DEFAULT_DEADLINE_MS = 8000;

function defineTool(spec) {
    const { name, description, inputSchema, effect, sensitivity, handler, normalise, maxChars } = spec || {};
    if (!NAME.test(name || '')) throw new TypeError('tool name must be snake_case');
    if (typeof description !== 'string' || !description.trim()) throw new TypeError(`${name}: description required`);
    if (!inputSchema || inputSchema.type !== 'object' || inputSchema.additionalProperties !== false) throw new TypeError(`${name}: inputSchema must be a closed object schema`);
    if (!EFFECTS.has(effect)) throw new TypeError(`${name}: effect must be read or write`);
    if (!SENSITIVITY.has(sensitivity)) throw new TypeError(`${name}: sensitivity must be public, household or private`);
    if (handler !== undefined && typeof handler !== 'function') throw new TypeError(`${name}: handler must be a function`);
    return Object.freeze({ name, description, inputSchema, effect, sensitivity, ...(handler ? { handler } : {}), ...(normalise ? { normalise } : {}), ...(maxChars ? { maxChars } : {}) });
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
            if (rule.enum && !rule.enum.includes(value)) return false;
        }
    }
    for (const key of schema.required || []) if (!Object.hasOwn(args, key)) return false;
    return true;
}

const mcpTool = tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
const localTool = tool => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.inputSchema } });

/**
 * createToolHost({ id, tools, context, call, trust, maxChars, deadlineMs })
 *   tools: defineTool() results
 *   context(ctx): optional, extends the per-call context handed to handlers ({ deadline, signal, turn })
 *   call(name, args, ctx): for integrations that dispatch themselves (validation and envelope are theirs)
 * host.call(name, args, { signal, turn, ...extra }) always resolves to a result object (extra options
 * reach the handler context); it never throws, except when the caller's own signal aborted.
 */
function createToolHost({ id, tools, context, call, trust, maxChars = 2400, deadlineMs = DEFAULT_DEADLINE_MS, timeoutResult } = {}) {
    if (!id) throw new TypeError('tool host needs an id');
    const byName = new Map(tools.map(tool => [tool.name, tool]));
    const wrap = (result, tool) => envelope(result, { source: id, ...(trust ? { trust } : {}), maxChars: tool?.maxChars || maxChars });
    async function run(name, rawArgs, { signal, turn, ...extra } = {}) {
        const tool = byName.get(name);
        if (!tool) return wrap({ status: 'invalid', reason: 'Unknown tool.' });
        if (tool.effect === 'write' && (!turn || typeof turn.utterance !== 'string' || !turn.utterance.trim())) {
            return wrap({ status: 'not-authorized', reason: 'There is no current spoken request to act on, so nothing was changed.' }, tool);
        }
        const dl = makeDeadline(deadlineMs, signal);
        try {
            const ctx = { ...extra, deadline: dl, signal: dl.signal, turn: turn || null };
            if (context) Object.assign(ctx, await context(ctx));
            const work = (async () => {
                // Integrations that dispatch themselves keep their own validation; the envelope is always applied.
                if (call && !tool.handler) return wrap(await call(name, rawArgs ?? {}, ctx), tool);
                const args = (tool.normalise || (a => normaliseArgs(tool.inputSchema, a)))(rawArgs ?? {});
                if (!validateArgs(tool.inputSchema, args)) return wrap({ status: 'invalid', reason: 'Invalid arguments.' }, tool);
                return wrap(await tool.handler(args, ctx), tool);
            })();
            const expired = new Promise(resolve => dl.signal.addEventListener('abort', () => resolve('expired'), { once: true }));
            const result = await Promise.race([work, expired]);
            if (result === 'expired') {
                work.catch(() => {});
                if (signal?.aborted) throw new KitError('aborted');
                return wrap(timeoutResult ? timeoutResult(tool) : { status: 'unavailable', reason: 'The service took too long to answer.', ...(tool.effect === 'write' ? { note: 'The change was not confirmed; do not say it happened.' } : {}) }, tool);
            }
            return result;
        } catch (error) {
            if (signal?.aborted) throw error;
            return wrap({ status: 'unavailable', reason: 'The service could not be reached.', ...(tool.effect === 'write' ? { note: 'The change was not confirmed; do not say it happened.' } : {}) }, tool);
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

module.exports = { defineTool, normaliseArgs, validateArgs, mcpTool, localTool, createToolHost, createMcpServer, serveStdio, DEFAULT_DEADLINE_MS };
