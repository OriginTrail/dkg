// openclaw-standin.mjs   A stand-in for a model, for openclaw-live.mjs: an HTTP server on 127.0.0.1 that speaks the chat completions API, without any model behind it.
// A message that contains "script#<id>" is answered by the plan with that id: first its tool calls, one after the other, then a short text. Every other request gets "ok".
// It keeps what a model would have seen: the tools it was offered, the whole request, and what each tool really returned.
// A request can hold older marks, too: from the transcript, and from recalled texts, which OpenClaw may put behind the message. The newest plan that isn't finished counts.
// OpenClaw may hide a tool behind its `dispatch_action`; then the call goes through that, as a model would do it.
import { createServer } from 'node:http';

const textOf = (content) => typeof content === 'string' ? content : Array.isArray(content) ? content.map((p) => typeof p === 'string' ? p : p?.text ?? '').join('\n') : '';
const MARK = /script#([a-z0-9]+)/g;
const markIn = (text) => [...text.matchAll(MARK)].at(-1)?.[1];

export class StandIn {
  constructor() { this.plans = new Map(); this.requests = []; this.count = 0; this.server = null; this.port = 0; }
  async start() {
    this.server = createServer((req, res) => { this.#handle(req, res).catch((e) => { try { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String(e?.message ?? e) } })); } catch { /* the caller is gone */ } }); });
    await new Promise((done, fail) => { this.server.once('error', fail); this.server.listen(0, '127.0.0.1', done); });
    this.port = this.server.address().port; return this.port;
  }
  stop() { for (const p of this.plans.values()) p.release(); this.server?.closeAllConnections?.(); this.server?.close(); }
  /** steps: [{ tool, args }]. hold: answer nothing until release() is called; `arrived` settles with the first request. Text to put into the message: plan.mark. */
  plan(steps = [], { say = '', hold = false } = {}) {
    const id = `t${(++this.count).toString(36).padStart(3, '0')}`; let release, arrive, finish;
    const gate = hold ? new Promise((r) => { release = r; }) : Promise.resolve();
    const plan = {
      id, number: this.count, mark: `script#${id}`, steps, say, requests: [], results: [], notOffered: [], via: [], here: false, over: false, gate, release: () => release?.(),
      arrived: new Promise((r) => { arrive = r; }), finished: new Promise((r) => { finish = r; }),
      arrive: () => { plan.here = true; arrive(); }, finish: () => { plan.over = true; finish(); },
    };
    this.plans.set(id, plan); return plan;
  }
  async #handle(req, res) {
    let raw = ''; for await (const part of req) raw += part;
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ object: 'list', data: [{ id: 'script', object: 'model' }] })); }
    if (!/\/chat\/completions$/.test(req.url ?? '')) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end('{"error":{"message":"only /chat/completions"}}'); }
    const body = JSON.parse(raw), messages = body.messages ?? [];
    const marked = messages.flatMap((m, i) => m.role === 'user' ? [...textOf(m.content).matchAll(MARK)].map((x) => ({ i, plan: this.plans.get(x[1]) })) : []).filter((x) => x.plan);
    const newest = (list) => list.reduce((best, x) => !best || x.plan.number >= best.plan.number ? x : best, undefined), found = newest(marked.filter((x) => !x.plan.over)) ?? newest(marked), at = found?.i ?? -1;
    const offered = (body.tools ?? []).map((t) => t.function?.name ?? t.name).filter(Boolean);
    let plan = found?.plan;
    const seen = { at: Date.now(), messages: messages.map((m) => ({ role: m.role, text: textOf(m.content), calls: m.tool_calls?.map((c) => `${c.function?.name} ${c.function?.arguments}`) })), offered, raw, system: messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => textOf(m.content)).join('\n') };
    this.requests.push(seen);
    // A sub-agent may get its task in the system prompt only. Recalled texts can hold older marks there, so only a plan nobody has asked for yet counts.
    if (!plan) { const p = this.plans.get(markIn(seen.system)); if (p && (!p.here || p.bySystem)) { p.bySystem = true; plan = p; } }
    // A request without tools is one of OpenClaw's own small ones, for example for a title.
    if (!plan || (!offered.length && plan.steps.length)) { if (plan) plan.requests.push(seen); return this.#answer(res, body, { text: 'ok' }); }
    plan.requests.push(seen); plan.arrive(); await plan.gate;
    const after = messages.slice(at + 1), results = after.filter((m) => m.role === 'tool').map((m) => textOf(m.content));
    if (results.length >= plan.results.length) plan.results = results;
    // Steps whose tool wasn't offered have no call in the transcript: they count as done.
    let step = after.filter((m) => m.role === 'assistant' && m.tool_calls?.length).length, call;
    const callable = plan.steps.filter(({ tool }) => offered.includes(tool) || offered.includes('dispatch_action'));
    for (const { tool } of plan.steps) if (!offered.includes(tool) && !offered.includes('dispatch_action') && !plan.notOffered.includes(tool)) plan.notOffered.push(tool);
    if (step < callable.length) { const { tool, args = {} } = callable[step], direct = offered.includes(tool); plan.via[step] = direct ? 'direct' : 'dispatch_action'; call = direct ? { name: tool, args } : { name: 'dispatch_action', args: { id: tool, args } }; }
    if (call) return this.#answer(res, body, { call, id: `call_${plan.id}_${step}` });
    plan.finish(); return this.#answer(res, body, { text: `Done, plan ${plan.id}.${plan.say ? ` ${plan.say}` : ''}` });
  }
  #answer(res, body, { text, call, id }) {
    const base = { id: `standin-${Date.now()}`, created: Math.floor(Date.now() / 1000), model: body.model ?? 'script' }, usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
    const calls = call && [{ index: 0, id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }], reason = call ? 'tool_calls' : 'stop';
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, finish_reason: reason, message: { role: 'assistant', content: text ?? null, ...(calls ? { tool_calls: calls.map(({ index, ...c }) => c) } : {}) } }], usage }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (choices, more = {}) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices, ...more })}\n\n`);
    send([{ index: 0, delta: { role: 'assistant', ...(calls ? { tool_calls: calls } : { content: text }) }, finish_reason: null }]);
    send([{ index: 0, delta: {}, finish_reason: reason }]); send([], { usage });
    res.write('data: [DONE]\n\n'); res.end();
  }
}
