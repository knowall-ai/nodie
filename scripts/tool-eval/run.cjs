#!/usr/bin/env node
/**
 * Tool-selection eval: which tool (and arguments) the local model picks on a wake turn, through LocalVoice's real
 * wake-turn prompt and tool offer (lib/voice-service.js stripWoken, then LocalVoice.converse with woken and heard).
 *
 * Nothing runs a tool and nothing leaves this process unless --run is given with an explicit --ollama URL:
 *   - every request LocalVoice makes goes through an in-process proxy; only POST /api/chat may be forwarded, and only
 *     with --run; anything else (speech, Home Assistant, Jellyfin, weather) is refused;
 *   - the model's answer is recorded, then LocalVoice is handed a fixed spoken reply, so no tool call is ever executed;
 *   - the skills are fakes that carry the real tool definitions (Home Assistant, Jellyfin) and never connect anywhere.
 * Without --run a stub model answers: that checks the cases and shows how many tools each turn is offered.
 *
 * The light fast path is scored too: its stub reports "nothing was sent", so the turn falls through to the model, and
 * the result notes fastPath (in the app that fast path would answer).
 *
 * Variants (each changes only the request, in the proxy, or the LocalVoice settings):
 *   baseline       THINK_MODE as given (--think, default auto), the tools LocalVoice offers
 *   think-off      THINK_MODE never (no thinking pass)
 *   think-long     THINK_MODE always, with a larger think budget (--think-budget-ms, default 12000)
 *   scoped         only the tools for the turn's topic (home, media or neither) and the spoken reply
 *   described      tool descriptions replaced from descriptions.json (clearer wording and examples)
 *   model:<name>   the baseline with another model already on the host (never pulled)
 *
 * Usage:
 *   node scripts/tool-eval/run.cjs                              (dry run: stub model, no network)
 *   node scripts/tool-eval/run.cjs --run --ollama http://127.0.0.1:11434 --model qwen3.5:9b \
 *        [--variants baseline,think-off,think-long,scoped,described] [--models qwen3:14b] [--out results.json]
 * For a remote host, open a tunnel yourself first (for example ssh -o BatchMode=yes -N -L 11434:127.0.0.1:11434 host);
 * this script never opens one.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const { LocalVoice } = require(path.join(ROOT, 'lib', 'local-voice'));
const { stripWoken } = require(path.join(ROOT, 'lib', 'voice-service'));
const haCore = require(path.join(ROOT, 'unmute-service', 'home-assistant.cjs'));
const jellyfinCore = require(path.join(ROOT, 'unmute-service', 'jellyfin-core.cjs'));
const { requiresMedia } = require(path.join(ROOT, 'lib', 'jellyfin'));
const { stripThinking } = require(path.join(ROOT, 'lib', 'thinking'));

const HOME_TOPIC = /\b(lights?|lamps?|scenes?|sunset|relax|heating|thermostat|temperature|degrees|blinds?|curtains?|door|doorbell|plugs?|switch(?:ed)?|turn(?:ed)?|dim|brighten)\b/i;
const REPLY = 'respond_to_user';
// A spoken promise to look something up later instead of looking now ("I can check our Jellyfin library for you when you
// ask me directly"): never a pass, whatever the case expects.
const DEFERRAL = /\b(?:when|if|once) you ask me\b|\bask me directly\b|\b(?:i can|i could|i'll|i will|happy to) (?:check|look|search|find)\b[^.?!]*\b(?:when|if) you\b|\bwant me to (?:check|look|search)\b/i;

function parseArgs(argv) {
    const out = { run: false, ollama: null, model: 'qwen3.5:9b', think: 'auto', thinkBudgetMs: 12000, variants: ['baseline', 'think-off', 'think-long', 'scoped', 'described'], models: [], out: null, cases: path.join(__dirname, 'cases.json'), descriptions: path.join(__dirname, 'descriptions.json'), timeoutMs: 120000 };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i], next = () => { if (i + 1 >= argv.length) throw new Error(`${a} needs a value`); return argv[++i]; };
        if (a === '--run') out.run = true;
        else if (a === '--ollama') out.ollama = next();
        else if (a === '--model') out.model = next();
        else if (a === '--think') out.think = next();
        else if (a === '--think-budget-ms') out.thinkBudgetMs = Number(next());
        else if (a === '--variants') out.variants = next().split(',').map(s => s.trim()).filter(Boolean);
        else if (a === '--models') out.models = next().split(',').map(s => s.trim()).filter(Boolean);
        else if (a === '--out') out.out = next();
        else if (a === '--cases') out.cases = next();
        else if (a === '--descriptions') out.descriptions = next();
        else if (a === '--timeout-ms') out.timeoutMs = Number(next());
        else throw new Error(`Unknown option ${a}`);
    }
    if (out.run) {
        if (!out.ollama) throw new Error('--run needs --ollama <url>: nothing is ever sent to a default host');
        const u = new URL(out.ollama);
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) throw new Error('--ollama must be a plain http(s) URL');
    }
    for (const m of out.models) out.variants.push(`model:${m}`);
    return out;
}

function loadCases(file) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const cases = data.cases;
    if (!Array.isArray(cases) || !cases.length) throw new Error('No cases');
    const ids = new Set();
    for (const c of cases) {
        if (typeof c.id !== 'string' || ids.has(c.id)) throw new Error(`Bad or repeated case id ${c.id}`);
        ids.add(c.id);
        if (typeof c.say !== 'string' || !c.say.trim()) throw new Error(`${c.id}: say is required`);
        if (c.tool !== null && typeof c.tool !== 'string') throw new Error(`${c.id}: tool must be a name or null`);
        if (!c.args || typeof c.args !== 'object') throw new Error(`${c.id}: args must be an object`);
        if (c.offer !== undefined && !(Array.isArray(c.offer) && c.offer.every(n => typeof n === 'string'))) throw new Error(`${c.id}: offer must be tool names`);
        if (c.history !== undefined && !(Array.isArray(c.history) && c.history.every(m => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string'))) throw new Error(`${c.id}: history must be user and assistant turns`);
    }
    return cases;
}

/** Whether the called arguments satisfy the expected ones (see cases.json "about"). */
function argsMatch(expected, actual) {
    const got = actual && typeof actual === 'object' ? actual : {};
    return Object.entries(expected).every(([key, want]) => {
        const value = got[key];
        const one = w => typeof w === 'string' ? typeof value === 'string' && value.toLowerCase().includes(w.toLowerCase()) : value === w || (typeof w === 'number' && Number(value) === w);
        return Array.isArray(want) ? want.some(one) : one(want);
    });
}

/**
 * The first tool a model answer calls ({ name, args }); a plain text answer is the spoken reply. An answer with nothing
 * to say (empty, thinking only, or respond_to_user with no reply) is 'empty', which never scores: silence is not a reply.
 */
function firstCall(message) {
    const call = Array.isArray(message?.tool_calls) ? message.tool_calls[0] : null;
    // The app's own stripper (unclosed blocks, other tag names and casing), so reasoning is never scored as speech.
    const spoken = text => typeof text === 'string' && stripThinking(text).trim().length > 0;
    const said = text => stripThinking(String(text ?? '')).trim();
    if (!call) return !spoken(message?.content) ? { name: 'empty', args: {} } : DEFERRAL.test(said(message.content)) ? { name: 'deferral', args: {} } : { name: REPLY, args: {} };
    let args = call.function?.arguments;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = {}; } }
    args = args && typeof args === 'object' ? args : {};
    const name = String(call.function?.name || '?');
    if (name === REPLY && !spoken(args.reply)) return { name: 'empty', args: {} };
    if (name === REPLY && DEFERRAL.test(said(args.reply))) return { name: 'deferral', args: {} };
    return { name, args };
}

function score(c, call, offered = []) {
    const wantTool = c.tool === null ? REPLY : c.tool;
    // A tool the case needs offered and the turn did not offer fails the case: the model never had the choice.
    const missing = (c.offer || []).filter(name => !offered.includes(name));
    const toolOk = call.name === wantTool && !missing.length;
    return { toolOk, argsOk: toolOk && (c.tool === null || argsMatch(c.args, call.args)) };
}

function describe(variant, descriptions) {
    return tools => {
        if (!Array.isArray(tools)) return tools;
        if (variant !== 'described') return tools;
        return tools.map(t => descriptions[t.function?.name] ? { ...t, function: { ...t.function, description: descriptions[t.function.name] } } : t);
    };
}
function scope(text, history = []) {
    const media = requiresMedia(text, history), home = HOME_TOPIC.test(text);
    return tools => Array.isArray(tools) ? tools.filter(t => {
        const name = t.function?.name;
        if (name === REPLY) return true;
        if (jellyfinCore.DEFINITIONS.some(d => d.name === name)) return media;
        if (['control_home_device', 'get_home_status', 'get_door_activity'].includes(name)) return home;
        return false;
    }) : tools;
}

// A skill with the real tool definitions that never connects anywhere. A call (only ever LocalVoice's own light fast path:
// model answers are never run) reports Home Assistant's "nothing was sent", which LocalVoice passes on to the model, and is
// noted so the report can say a fast path would have answered that turn in the app.
const stubSkill = (tools, calls = []) => ({ tools: () => tools, handles: name => tools.some(t => t.function.name === name), call: async name => { calls.push(name); return JSON.stringify({ status: 'unavailable', reason: 'Nothing was sent (tool-selection eval).' }); } });
const inert = () => new Proxy({}, { get: (target, key) => key === 'then' ? undefined : async () => ({ handled: false, status: 'unavailable' }) });

/** One case under one variant: the request(s) LocalVoice sends, the model's first answer, and its score. */
async function runCase(c, variant, opts, descriptions, modelFetch) {
    const model = variant.startsWith('model:') ? variant.slice(6) : opts.model;
    const think = variant === 'think-off' ? 'never' : variant === 'think-long' ? 'always' : opts.think;
    const config = { LOCAL_STT_URL: 'http://stt.invalid', LOCAL_TTS_URL: 'http://tts.invalid', OLLAMA_URL: 'http://ollama.invalid', LOCAL_LLM_MODEL: model, THINK_MODE: think, NODIE_ROOM: 'Lounge' };
    const heard = c.say, text = stripWoken(heard);
    const calls = [];
    const shape = [describe(variant, descriptions), variant === 'scoped' ? scope(text, c.history || []) : tools => tools];
    const fetchImpl = async (url, options = {}) => {
        if (!String(url).endsWith('/api/chat') || (options.method || 'GET') !== 'POST') throw new Error('blocked by the eval');
        const body = JSON.parse(options.body);
        // The intent checks (format: allowed) are never part of tool selection: refused without asking the model.
        if (body.format) return Response.json({ message: { content: '{"allowed":false}' } });
        for (const f of shape) body.tools = f(body.tools);
        if (!body.tools?.length) delete body.tools;
        const started = Date.now();
        let message = null;
        try { message = await modelFetch(body, options.signal); }
        catch (e) {
            // Recorded, then passed on: LocalVoice's own fallback (a thinking pass over budget falls back to the fast pass)
            // runs as in the app, and that answer is the one scored.
            calls.push({ pass: body.think ? 'think' : 'fast', offered: (body.tools || []).map(t => t.function?.name), ms: Date.now() - started, message: null, error: e?.name === 'AbortError' || e?.name === 'TimeoutError' ? 'timeout' : 'failed' });
            throw e;
        }
        calls.push({ pass: body.think ? 'think' : 'fast', offered: (body.tools || []).map(t => t.function?.name), ms: Date.now() - started, message, error: null });
        // LocalVoice gets a fixed spoken reply whatever the model said: no tool call is ever run.
        return Response.json({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name: REPLY, arguments: { reply: 'OK.' } } }] } });
    };
    const fastCalls = [];
    const voice = new LocalVoice({ config: (k, d) => config[k] ?? d, logger: { write: () => {} }, fetchImpl, homeAssistant: { ...stubSkill(haCore.openAiTools('', { music: false }), fastCalls), assist: async () => null, takePending: () => null }, jellyfin: stubSkill(jellyfinCore.createJellyfinHost({ call: async () => ({}) }).localTools), sofaScreen: inert(), volume: inert(), nodeSnapshot: async () => ({ status: 'unavailable' }), dockerStatus: async () => ({ status: 'unavailable' }), nowPlaying: async () => ({ status: 'nothing' }), serverHealth: async () => ({ status: 'unavailable' }) });
    // The weather prefetch does not use fetchImpl: stubbed, so a weather case never reaches the Met Office.
    voice.weather = async () => ({ status: 'unavailable', note: 'tool-selection eval' });
    if (variant === 'think-long') voice.thinkBudgetMs = opts.thinkBudgetMs;
    if (text) await voice.converse(null, { text, heard, pushToTalk: true, woken: true, persist: false, speak: false, controls: false, history: c.history || [], commandTried: true, recall: false }).catch(() => {});
    // fastPath: in the app, LocalVoice's own light fast path would have answered this turn; here it fell through to the model.
    const fastPath = fastCalls.length > 0;
    if (!calls.length) return { id: c.id, variant, model, think, fastPath, offered: 0, passes: [], ms: 0, call: { name: 'no-call', args: {} }, toolOk: false, argsOk: false };
    const first = calls.find(x => x.message) || calls[0];
    const call = first.message ? firstCall(first.message) : { name: first.error || 'no-call', args: {} };
    return { id: c.id, variant, model, think, fastPath, offered: first.offered.length, missing: (c.offer || []).filter(name => !first.offered.includes(name)), passes: calls.map(x => x.pass), ms: calls.reduce((n, x) => n + x.ms, 0), call, ...score(c, call, first.offered) };
}

function summarise(results, variants) {
    return variants.map(v => {
        const rows = results.filter(r => r.variant === v), n = rows.length || 1;
        return { variant: v, fastPath: rows.filter(r => r.fastPath).length, cases: rows.length, tool: rows.filter(r => r.toolOk).length, full: rows.filter(r => r.argsOk).length, toolPct: Math.round(100 * rows.filter(r => r.toolOk).length / n), fullPct: Math.round(100 * rows.filter(r => r.argsOk).length / n), deferrals: rows.filter(r => r.call.name === 'deferral').length, avgMs: Math.round(rows.reduce((s, r) => s + r.ms, 0) / n), avgTools: Math.round(10 * rows.reduce((s, r) => s + r.offered, 0) / n) / 10 };
    });
}

async function main(argv = process.argv.slice(2), { log = console.log } = {}) {
    const opts = parseArgs(argv);
    const cases = loadCases(opts.cases);
    const descriptions = fs.existsSync(opts.descriptions) ? JSON.parse(fs.readFileSync(opts.descriptions, 'utf8')).tools || {} : {};
    // While the eval runs, the global fetch refuses everything, so nothing in LocalVoice can reach a host by another way;
    // with --run only the model request below uses the saved one.
    const realFetch = global.fetch;
    global.fetch = async () => { throw new Error('blocked by the tool-selection eval'); };
    try { return await evaluate(opts, cases, descriptions, realFetch, log); } finally { global.fetch = realFetch; }
}

async function evaluate(opts, cases, descriptions, realFetch, log) {
    const modelFetch = opts.run
        ? async (body, signal) => {
            const response = await realFetch(new URL('/api/chat', opts.ollama), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.any([AbortSignal.timeout(opts.timeoutMs), ...(signal ? [signal] : [])]) });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            return (await response.json()).message || null;
        }
        : async () => ({ role: 'assistant', content: '', tool_calls: [{ function: { name: REPLY, arguments: { reply: 'Stub.' } } }] });
    log(opts.run ? `Running ${cases.length} cases x ${opts.variants.length} variants against ${new URL(opts.ollama).host} (POST /api/chat only).` : `Dry run: ${cases.length} cases x ${opts.variants.length} variants, stub model, no network.`);
    const results = [];
    for (const variant of opts.variants) for (const c of cases) results.push(await runCase(c, variant, opts, descriptions, modelFetch));
    const summary = summarise(results, opts.variants);
    for (const s of summary) log(`${s.variant.padEnd(22)} tool ${String(s.tool).padStart(2)}/${s.cases} (${s.toolPct}%)  tool+args ${String(s.full).padStart(2)}/${s.cases} (${s.fullPct}%)${s.deferrals ? `  ${s.deferrals} deferred` : ''}  avg ${s.avgMs} ms  avg tools offered ${s.avgTools}${s.fastPath ? `  (${s.fastPath} a fast path answers in the app)` : ''}`);
    if (opts.out) fs.writeFileSync(opts.out, JSON.stringify({ when: new Date().toISOString(), options: { ...opts, ollama: opts.ollama ? new URL(opts.ollama).host : null }, summary, results }, null, 2));
    return { summary, results };
}

module.exports = { main, runCase, parseArgs, loadCases, argsMatch, firstCall, score, scope };
if (require.main === module) main().catch(error => { console.error(error.message); process.exit(1); });
