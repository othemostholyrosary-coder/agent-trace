// Claude Code / Codex JSONL adapter. Converts session events to the viewer's
// normalized span format. Durations come from event timestamps, never payload size.
export const DEFAULT_RATES = { input: 3 / 1_000_000, output: 15 / 1_000_000 };

const asArray = (x) => Array.isArray(x) ? x : [];
const obj = (x) => x && typeof x === 'object' ? x : {};
const stableId = (s) => Array.from(String(s)).reduce((h, c) => ((h * 33) ^ c.charCodeAt(0)) >>> 0, 5381).toString(16).padStart(8, '0');
const text = (x) => typeof x === 'string' ? x : JSON.stringify(x ?? '');
const NS_PER_MS = 1_000_000n;

function timestampNs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (Math.abs(value) >= 1e15) return BigInt(Math.trunc(value));
    return BigInt(Math.round(value * (Math.abs(value) < 1e12 ? 1e9 : 1e6)));
  }
  if (typeof value !== 'string' || !value) return null;
  if (/^-?\d+$/.test(value)) {
    try {
      const n = BigInt(value);
      if (n > 10n ** 17n || n < -(10n ** 17n)) return n;
      if (n > 10n ** 12n || n < -(10n ** 12n)) return n * NS_PER_MS;
      return n * 1_000_000_000n;
    } catch { return null; }
  }
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) return null;
  const fraction = value.match(/\.(\d+)(?=Z|[+-]\d\d(?::?\d\d)?$)/i)?.[1];
  if (!fraction) return BigInt(millis) * NS_PER_MS;
  // Date.parse keeps only milliseconds. Replace the fraction with .000, then
  // add the original fraction at ns precision (Codex may emit 6+ digits).
  const base = Date.parse(value.replace(/\.\d+(?=Z|[+-]\d\d(?::?\d\d)?$)/i, '.000'));
  if (!Number.isFinite(base)) return BigInt(millis) * NS_PER_MS;
  const nsFraction = BigInt((fraction + '000000000').slice(0, 9));
  return BigInt(base) * NS_PER_MS + nsFraction;
}
function eventPayload(event) { return obj(event.payload || event.item); }
function eventTimestamp(event) { return timestampNs(event.timestamp ?? event.time ?? event.created_at); }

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

export function calculateCost(inputTokens = 0, outputTokens = 0, rates = DEFAULT_RATES) {
  return (Number(inputTokens || 0) * rates.input) + (Number(outputTokens || 0) * rates.output);
}
function getUsage(value) {
  const u = obj(value);
  const nested = obj(u.total_token_usage || u.usage);
  const source = Object.keys(nested).length ? nested : u;
  const input = Number(source.input_tokens ?? source.input ?? source.prompt_tokens ?? 0);
  const output = Number(source.output_tokens ?? source.output ?? source.completion_tokens ?? 0);
  return { input: Number.isFinite(input) ? input : 0, output: Number.isFinite(output) ? output : 0, raw: source };
}
function toolName(name) {
  const n = String(name || 'Tool');
  if (/^(?:exec_command|shell|shell_command|bash)$/i.test(n)) return 'Bash';
  if (/^(?:read_file|readfile)$/i.test(n)) return 'Read';
  if (/^(?:edit_file|apply_patch|write_file)$/i.test(n)) return 'Edit';
  if (/^(?:grep|search|ripgrep)$/i.test(n)) return 'Grep';
  if (/^(?:spawn_agent|subagent|delegate_task)$/i.test(n)) return 'Subagent';
  return n;
}
function resultContent(result) {
  if (!result) return '';
  return result.content ?? result.output ?? result.result ?? '';
}
function makeSpan(tid, id, parent, name, start, end, attributes, source, status = 'unset', statusMessage = '') {
  return {
    traceId: tid, spanId: String(id), parentSpanId: String(parent || ''), name,
    service: 'agent', kind: parent ? 'client' : 'internal', startAbs: start, endAbs: end,
    statusCode: status, statusMessage, attributes: sanitizeValue(attributes),
    resourceAttributes: { 'agent.runtime': 'local' }, events: [], links: [], raw: source,
  };
}

/** Parse Claude Code and Codex JSONL using each event's recorded timestamp. */
export function parseAgentJsonl(input, { rates = DEFAULT_RATES, traceId = 'agent-trace' } = {}) {
  const events = [];
  for (const line of String(input).split(/\r?\n/).filter(Boolean)) {
    try { events.push(JSON.parse(line)); } catch { /* tolerate an incomplete live-tail line */ }
  }
  const turns = new Map();
  const calls = [];
  const results = new Map();
  const usageByTurn = new Map();
  let currentCodexTurn = 'codex-turn-1';
  let codexTurnIndex = 1;
  let assistantIndex = 0;
  let lastEventTime = 0n;
  let codexPreviousTotal = { input: 0, output: 0 };

  const noteUsage = (turnId, usageValue, cumulative = false) => {
    const usage = getUsage(usageValue);
    let input = usage.input;
    let output = usage.output;
    if (cumulative) {
      input = Math.max(0, input - codexPreviousTotal.input);
      output = Math.max(0, output - codexPreviousTotal.output);
      codexPreviousTotal = { input: usage.input, output: usage.output };
    }
    const previous = usageByTurn.get(turnId) || { input: 0, output: 0, raw: {} };
    usageByTurn.set(turnId, {
      input: previous.input + input,
      output: previous.output + output,
      raw: { ...previous.raw, ...usage.raw },
    });
  };
  const ensureTurn = (id, time, source) => {
    const key = String(id || `assistant-turn-${++assistantIndex}`);
    let turn = turns.get(key);
    if (!turn) {
      turn = { id: key, start: time, end: time, source };
      turns.set(key, turn);
    } else if (time < turn.start) turn.start = time;
    if (time > turn.end) turn.end = time;
    return turn;
  };
  const nextFallbackTime = (event) => {
    const t = eventTimestamp(event);
    if (t !== null) lastEventTime = t;
    else lastEventTime += NS_PER_MS;
    return lastEventTime;
  };
  const addCall = (turn, call, time, source) => {
    const id = String(call.id || call.call_id || `call-${calls.length}`);
    calls.push({
      id, name: toolName(call.name || call.tool_name), input: call.input ?? call.arguments ?? {},
      parent: turn.id, time, source,
    });
  };

  for (const event of events) {
    const type = event.type || event.kind || event.event;
    const payload = eventPayload(event);
    const message = obj(event.message);
    const time = nextFallbackTime(event);
    const explicitTurn = event.turn_id || payload.turn_id || event.response_id || payload.response_id;

    if (type === 'turn_context' || type === 'turn_started' || type === 'turn_start') {
      currentCodexTurn = String(explicitTurn || payload.id || `codex-turn-${++codexTurnIndex}`);
      continue;
    }

    if (type === 'assistant' && (message.role === 'assistant' || Array.isArray(message.content) || message.type === 'message')) {
      const id = String(message.id || event.uuid || `claude-turn-${++assistantIndex}`);
      const turn = ensureTurn(id, time, event);
      if (message.usage || event.usage) noteUsage(id, message.usage || event.usage);
      for (const item of asArray(message.content)) {
        if (item?.type === 'tool_use' || item?.type === 'function_call') {
          addCall(turn, { id: item.id || item.call_id, name: item.name || item.tool_name, input: item.input ?? item.arguments }, time, item);
        }
      }
      continue;
    }

    if (type === 'response_item') {
      const item = payload;
      if (item.type === 'message' && item.role === 'assistant') {
        const id = String(explicitTurn || item.turn_id || currentCodexTurn);
        const turn = ensureTurn(id, time, event);
        if (item.usage || event.usage) noteUsage(id, item.usage || event.usage);
        for (const part of asArray(item.content)) {
          if (part?.type === 'tool_use' || part?.type === 'function_call') {
            addCall(turn, { id: part.id || part.call_id, name: part.name || part.tool_name, input: part.input ?? part.arguments }, time, part);
          }
        }
      } else if (item.type === 'function_call') {
        const id = String(explicitTurn || currentCodexTurn);
        const turn = ensureTurn(id, time, event);
        let args = item.arguments ?? {};
        if (typeof args === 'string') { try { args = JSON.parse(args); } catch { /* keep raw input */ } }
        addCall(turn, { id: item.call_id || item.id, name: item.name, input: args }, time, item);
      } else if (item.type === 'function_call_output') {
        results.set(String(item.call_id || item.tool_use_id || ''), { ...item, time, source: event });
      } else if (item.type === 'message' && item.role === 'user') {
        currentCodexTurn = String(explicitTurn || `codex-turn-${++codexTurnIndex}`);
      }
      continue;
    }

    if (type === 'user') {
      for (const item of asArray(message.content)) {
        if (item?.type === 'tool_result' || item?.type === 'function_call_output') {
          results.set(String(item.tool_use_id || item.call_id || ''), { ...item, time, source: event });
        }
      }
      const usage = event.usage || event.info?.total_token_usage;
      if (usage && explicitTurn) noteUsage(String(explicitTurn), usage);
      if (!asArray(message.content).some((item) => item?.type === 'tool_result' || item?.type === 'function_call_output')) {
        currentCodexTurn = String(explicitTurn || `codex-turn-${++codexTurnIndex}`);
      }
      continue;
    }

    if (type === 'event_msg' && payload.type === 'token_count') {
      const info = obj(payload.info);
      const turnId = String(explicitTurn || currentCodexTurn);
      if (info.last_token_usage) {
        noteUsage(turnId, info.last_token_usage);
        if (info.total_token_usage) codexPreviousTotal = getUsage(info.total_token_usage);
      }
      else if (info.total_token_usage) noteUsage(turnId, info.total_token_usage, true);
      else if (info.input_tokens !== undefined || info.output_tokens !== undefined) noteUsage(turnId, info);
      continue;
    }

    if (type === 'function_call_output' || type === 'tool_result') {
      results.set(String(event.call_id || event.tool_use_id || ''), { ...event, time, source: event });
    }
  }

  const spans = [];
  const callsByTurn = new Map();
  for (const call of calls) {
    if (!callsByTurn.has(call.parent)) callsByTurn.set(call.parent, []);
    callsByTurn.get(call.parent).push(call);
  }
  for (const turn of turns.values()) {
    const childCalls = callsByTurn.get(turn.id) || [];
    const childEnds = [];
    const turnUsage = usageByTurn.get(turn.id) || { input: 0, output: 0, raw: {} };
    for (const call of childCalls) {
      const result = results.get(call.id);
      const resultTime = result?.time;
      const end = resultTime !== undefined && resultTime > call.time ? resultTime : call.time;
      childEnds.push(end);
      const content = resultContent(result);
      const failed = Boolean(result?.is_error || result?.error || result?.status === 'error');
      spans.push(makeSpan(
        traceId, `tool-${stableId(call.id)}`, turn.id, call.name, call.time, end, {
          'agent.kind': 'tool', 'tool.name': call.name,
          'tool.input': sanitizeValue(call.input, 'input'),
          'tool.output': sanitizeValue(content, 'output'),
          'tool.pending': !result,
          input_tokens: 0, output_tokens: 0, cost_usd: 0,
        }, { call: call.source, result: result?.source || result || null },
        failed ? 'error' : 'unset', failed ? text(content).slice(0, 500) : '',
      ));
    }
    for (const end of childEnds) if (end > turn.end) turn.end = end;
    const end = turn.end > turn.start ? turn.end : turn.start;
    spans.push(makeSpan(traceId, turn.id, '', 'Assistant turn', turn.start, end, {
      ...sanitizeValue(turnUsage.raw),
      'agent.kind': 'assistant',
      input_tokens: turnUsage.input,
      output_tokens: turnUsage.output,
      cost_usd: calculateCost(turnUsage.input, turnUsage.output, rates),
      'cost.estimated': true,
    }, turn.source));
  }

  if (!spans.length) {
    const now = BigInt(Date.now()) * NS_PER_MS;
    spans.push(makeSpan(traceId, 'empty-session', '', 'Agent session', now, now, { 'agent.kind': 'session' }, {}));
  }
  return spans;
}

export function parseAgentJsonlText(input, options) { return parseAgentJsonl(input, options); }
