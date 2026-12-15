import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTrace } from '../model.js';
import { computeCriticalPath } from '../criticalPath.js';
import { parseAgentJsonl, calculateCost, sanitizeValue } from './agent-jsonl.ts';

const record = (value) => JSON.stringify(value);
const lines = (...values) => values.map(record).join('\n');
const ns = (span) => span.endAbs - span.startAbs;

 test('Claude parallel tools use real result timestamps and remain children of their assistant turn', () => {
  const input = lines(
    { type: 'assistant', timestamp: '2026-01-01T00:00:00.000Z', message: { id: 'turn-a', usage: { input_tokens: 100, output_tokens: 20 }, content: [
      { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/tmp/a' } },
      { type: 'tool_use', id: 'grep-1', name: 'Grep', input: { pattern: 'TODO' } },
    ] } },
    { type: 'user', timestamp: '2026-01-01T00:00:00.050Z', message: { content: [{ type: 'tool_result', tool_use_id: 'read-1', content: 'file contents' }] } },
    { type: 'user', timestamp: '2026-01-01T00:00:01.500Z', message: { content: [{ type: 'tool_result', tool_use_id: 'grep-1', content: 'match' }] } },
  );
  const spans = parseAgentJsonl(input);
  const parent = spans.find((span) => span.name === 'Assistant turn');
  const read = spans.find((span) => span.name === 'Read');
  const grep = spans.find((span) => span.name === 'Grep');
  assert.ok(parent && read && grep);
  assert.equal(read.parentSpanId, parent.spanId);
  assert.equal(grep.parentSpanId, parent.spanId);
  assert.equal(read.startAbs, grep.startAbs, 'parallel Claude tool calls share their assistant-message start');
  assert.equal(ns(read), 50_000_000n);
  assert.equal(ns(grep), 1_500_000_000n);
  assert.equal(ns(parent), 1_500_000_000n);
  assert.equal(read.attributes['tool.pending'], false);
  const cp = computeCriticalPath(buildTrace(spans));
  assert.equal(cp.total, 1_500_000_000);
  assert.equal(cp.uids.size, 1, 'the long-running Grep child is the critical path');
});

test('Codex payload-format function calls pair with output timestamps and preserve turn nesting', () => {
  const input = lines(
    { timestamp: '2026-01-01T00:00:00.000Z', type: 'turn_context', payload: { turn_id: 'codex-turn-7' } },
    { timestamp: '2026-01-01T00:00:00.100Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Searching' }] } },
    { timestamp: '2026-01-01T00:00:00.100Z', type: 'response_item', payload: { type: 'function_call', call_id: 'call-grep', name: 'grep', arguments: '{"pattern":"TODO"}' } },
    { timestamp: '2026-01-01T00:00:01.600Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-grep', output: 'found' } },
    { timestamp: '2026-01-01T00:00:01.700Z', type: 'event_msg', payload: { type: 'token_count', turn_id: 'codex-turn-7', info: { total_token_usage: { input_tokens: 80, output_tokens: 12 }, last_token_usage: { input_tokens: 80, output_tokens: 12 } } } },
  );
  const spans = parseAgentJsonl(input);
  const turn = spans.find((span) => span.name === 'Assistant turn');
  const grep = spans.find((span) => span.name === 'Grep');
  assert.ok(turn && grep);
  assert.equal(turn.spanId, 'codex-turn-7');
  assert.equal(grep.parentSpanId, turn.spanId);
  assert.equal(ns(grep), 1_500_000_000n);
  assert.equal(ns(turn), 1_500_000_000n);
  assert.equal(grep.attributes['tool.output'], 'found');
  assert.equal(turn.attributes.input_tokens, 80);
  assert.equal(turn.attributes.output_tokens, 12);
  assert.equal(turn.attributes.cost_usd, calculateCost(80, 12));
});

test('cumulative Codex token counts are converted to per-turn deltas, not double-counted', () => {
  const input = lines(
    { timestamp: '2026-01-01T00:00:00.000Z', type: 'turn_context', payload: { turn_id: 'one' } },
    { timestamp: '2026-01-01T00:00:00.100Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [] } },
    { timestamp: '2026-01-01T00:00:00.200Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100, output_tokens: 10 }, last_token_usage: { input_tokens: 100, output_tokens: 10 } } } },
    { timestamp: '2026-01-01T00:00:01.000Z', type: 'turn_context', payload: { turn_id: 'two' } },
    { timestamp: '2026-01-01T00:00:01.100Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [] } },
    { timestamp: '2026-01-01T00:00:01.200Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 150, output_tokens: 20 } } } },
  );
  const turns = parseAgentJsonl(input).filter((span) => span.name === 'Assistant turn');
  assert.equal(turns.find((span) => span.spanId === 'one').attributes.input_tokens, 100);
  assert.equal(turns.find((span) => span.spanId === 'two').attributes.input_tokens, 50);
  assert.equal(turns.find((span) => span.spanId === 'two').attributes.output_tokens, 10);
});

test('cost math uses configured input/output rates', () => {
  assert.equal(calculateCost(1_000_000, 1_000_000), 18);
  const span = parseAgentJsonl(record({ type: 'assistant', message: { id: 'turn', usage: { input_tokens: 1_000, output_tokens: 200 }, content: [] } }))[0];
  assert.equal(span.attributes.cost_usd, 0.006);
  assert.equal(calculateCost(100, 20, { input: 1 / 1_000_000, output: 2 / 1_000_000 }), 0.00014);
});

test('redacts secrets, sensitive fields, and local paths while preserving token count fields', () => {
  const safe = sanitizeValue({ api_key: 'sk-12345678901234567890', file: '/home/alice/private.txt', body: 'token=abcdefghijk', input_tokens: 123, output_tokens: 45 });
  assert.equal(safe.api_key, '[REDACTED]');
  assert.equal(safe.file, '[LOCAL_PATH]');
  assert.match(safe.body, /REDACTED/);
  assert.equal(safe.input_tokens, 123);
  assert.equal(safe.output_tokens, 45);
});

test('unmatched live tool calls are marked pending and do not receive invented durations', () => {
  const input = record({ type: 'assistant', timestamp: '2026-01-01T00:00:00.000Z', message: { id: 'pending-turn', content: [{ type: 'tool_use', id: 'pending-call', name: 'Bash', input: { command: 'npm test' } }] } });
  const spans = parseAgentJsonl(input);
  const tool = spans.find((span) => span.name === 'Bash');
  assert.equal(ns(tool), 0n);
  assert.equal(tool.attributes['tool.pending'], true);
});
