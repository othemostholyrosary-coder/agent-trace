// Claude Code / Codex JSONL adapter. Converts agent events to the viewer's
// normalized span format. Pricing defaults are explicit estimates; overrideable.
export const DEFAULT_RATES = { input: 3 / 1_000_000, output: 15 / 1_000_000 };

const asArray = (x) => Array.isArray(x) ? x : [];
const obj = (x) => x && typeof x === 'object' ? x : {};
const isoNs = (iso) => {
  const ms = Date.parse(iso || '');
  return Number.isFinite(ms) ? BigInt(ms) * 1_000_000n : null;
};
const stableId = (s) => Array.from(String(s)).reduce((h, c) => ((h * 33) ^ c.charCodeAt(0)) >>> 0, 5381).toString(16).padStart(8, '0');
const text = (x) => typeof x === 'string' ? x : JSON.stringify(x ?? '');

export function calculateCost(inputTokens = 0, outputTokens = 0, rates = DEFAULT_RATES) {
  return (Number(inputTokens || 0) * rates.input) + (Number(outputTokens || 0) * rates.output);
}

function redactText(value) {
  return String(value)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16})\b/g, '[REDACTED_SECRET]')
    .replace(/\b(api[_-]?key|token|password|secret|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .replace(/\/(?:Users|home)\/[^\s"'`]+/g, '[LOCAL_PATH]')
    .replace(/\b[A-Z]:\\Users\\[^\s"'`]+/gi, '[LOCAL_PATH]');
}
export function sanitizeValue(value, key = '') {
  if (/^(?:input|output|total|cached|cache_read|cache_creation|prompt|completion)[_-]?tokens?$/i.test(key)) return value;
  if (/secret|token|password|authorization|api[_-]?key|credential|env(?:ironment)?(?:_?var)?/i.test(key)) return '[REDACTED]';
  if (Array.isArray(value)) return value.map((v) => sanitizeValue(v, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeValue(v, k)]));
  if (typeof value === 'string') return redactText(value);
  return value;
}

/** Parse newline-delimited Claude Code or Codex session events. */
export function parseAgentJsonl(input, { rates = DEFAULT_RATES, traceId = 'agent-trace' } = {}) {
  const lines = String(input).split(/\r?\n/).filter(Boolean);
  const events = [];
  for (const line of lines) { try { events.push(JSON.parse(line)); } catch { /* tolerate an incomplete live tail line */ } }
  const raw = [];
  const calls = new Map();
  const results = new Map();
  const usageByTurn = new Map();
  let currentTurn = 'turn-1';
  let turnIndex = 0;
  let previousTime = Date.now() - Math.max(1, events.length) * 10;
  const eventTime = (e) => isoNs(e.timestamp || e.time || e.created_at);
  const timestamp = (e) => { const t = eventTime(e); if (t !== null) previousTime = Number(t / 1_000_000n); else previousTime += 5; return BigInt(previousTime) * 1_000_000n; };
  for (const e of events) {
    const type = e.type || e.kind || e.event;
    const msg = obj(e.message);
    if (type === 'assistant' || type === 'response_item' && (e.item?.type === 'message' || e.item?.type === 'function_call' || e.message)) {
      if (type === 'assistant' && (e.subtype === 'api_error' || msg.role === 'assistant')) { currentTurn = `turn-${++turnIndex}`; }
      const content = type === 'assistant' ? asArray(msg.content) : asArray(e.item?.content || msg.content);
      const turnId = String(msg.id || e.turn_id || e.response_id || currentTurn);
      const start = timestamp(e);
      const usage = obj(msg.usage || e.usage || e.info?.total_token_usage);
      if (Object.keys(usage).length) usageByTurn.set(turnId, usage);
      const callsHere = [];
      for (const c of content) if (c?.type === 'tool_use' || c?.type === 'function_call') callsHere.push({id:c.id||c.call_id||`call-${calls.size}`,name:c.name||c.tool_name||'Tool',input:c.input??c.arguments??{},time:start});
      if (type === 'response_item' && e.item?.type === 'function_call') {
        let input=e.item.arguments||{}; if(typeof input==='string'){try{input=JSON.parse(input);}catch{}}
        callsHere.push({id:e.item.call_id||e.item.id||`call-${calls.size}`,name:e.item.name||'Tool',input,time:start});
      }
      const end = start + 1_000_000n;
      raw.push(makeSpan(traceId, turnId, '', 'Assistant turn', start, end, { 'agent.kind':'assistant', input_tokens:Number(usage.input_tokens||usage.input||0), output_tokens:Number(usage.output_tokens||usage.output||0), cost_usd:calculateCost(usage.input_tokens||usage.input,usage.output_tokens||usage.output,rates), ...usage }, e));
      for (const c of callsHere) { c.parent=turnId; c.turn=turnId; calls.set(c.id,c); }
    } else if (type === 'user' || type === 'response_item' && e.item?.type === 'function_call_output') {
      const content = type === 'user' ? asArray(msg.content) : [e.item];
      const t = timestamp(e);
      for (const c of content) {
        if (c?.type === 'tool_result' || c?.type === 'function_call_output') results.set(c.tool_use_id||c.call_id,c);
      }
      // User entries may carry final turn usage totals.
      const usage = obj(e.usage || e.info?.total_token_usage);
      if (Object.keys(usage).length) usageByTurn.set(currentTurn, usage);
      void t;
    } else if (type === 'event_msg' && e.payload?.type === 'token_count') {
      const info=obj(e.payload.info);
      if (Object.keys(info).length) usageByTurn.set(String(e.turn_id||currentTurn), info.total_token_usage||info);
    } else if (type === 'function_call_output' || type === 'tool_result') {
      results.set(e.call_id||e.tool_use_id,e);
    }
  }
  // A second pass groups tool calls into the assistant turn and gives concurrent
  // calls a shared start window instead of serializing their observed output order.
  const turnSpans = raw.filter(s => s.name === 'Assistant turn');
  let toolIndex = 0;
  for (const [id, call] of calls) {
    const parent = turnSpans.find(s => s.spanId === call.turn) || turnSpans[0];
    if (!parent) continue;
    const result = results.get(id);
    const start = call.time;
    const durationMs = Math.max(3, Math.min(350, text(result?.content ?? result?.output ?? '').length / 28));
    const end = start + BigInt(Math.round(durationMs * 1e6));
    const attrs = {
      'agent.kind':'tool', 'tool.name':call.name,
      'tool.input':sanitizeValue(call.input,'input'),
      'tool.output':sanitizeValue(result?.content ?? result?.output ?? '', 'output'),
      'input_tokens':0, 'output_tokens':0, 'cost_usd':0,
    };
    raw.push(makeSpan(traceId, `tool-${stableId(id)}-${toolIndex++}`, parent.spanId, call.name, start, end, attrs, { call, result }));
  }
  // Add usage to assistant spans, including Codex aggregate token fields.
  for (const s of turnSpans) {
    const usage = usageByTurn.get(s.spanId);
    if (usage) {
      const input = Number(usage.input_tokens ?? usage.input ?? usage.total_token_usage?.input_tokens ?? 0);
      const output = Number(usage.output_tokens ?? usage.output ?? usage.total_token_usage?.output_tokens ?? 0);
      Object.assign(s.attributes,{input_tokens:input,output_tokens:output,cost_usd:calculateCost(input,output,rates)});
    }
  }
  // If a JSONL stream consists only of tool messages, still render a useful root.
  if (!raw.length) {
    const now = BigInt(Date.now()) * 1_000_000n;
    raw.push(makeSpan(traceId, 'empty-session', '', 'Agent session', now, now+1_000_000n, {'agent.kind':'session'}, {}));
  }
  return raw;
}
function makeSpan(tid,id,parent,name,start,end,attributes,source) {
  return { traceId:tid, spanId:String(id), parentSpanId:String(parent||''), name, service:'agent', kind:parent?'client':'internal', startAbs:start, endAbs:end, statusCode:'unset', statusMessage:'', attributes:sanitizeValue(attributes), resourceAttributes:{'agent.runtime':'local'}, events:[], links:[], raw:source };
}

export function parseAgentJsonlText(input, opts) { return parseAgentJsonl(input, opts); }
