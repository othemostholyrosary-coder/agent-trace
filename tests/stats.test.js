import test from 'node:test';
import assert from 'node:assert/strict';

import { fixtureText, MS } from './helpers.js';
import { parseTraceText } from '../src/parsers/detect.js';
import { buildTrace } from '../src/model.js';
import { computeCriticalPath } from '../src/criticalPath.js';
import { serviceSummary, traceStats, formatDuration, formatPercent } from '../src/stats.js';

test('service summary rolls up counts, self time and errors', () => {
  const t = buildTrace(parseTraceText(fixtureText('jaeger.json')).spans);
  const rows = serviceSummary(t);
  assert.deepEqual(rows.map((r) => r.service).sort(), ['api-gateway', 'search-index']);

  const idx = rows.find((r) => r.service === 'search-index');
  assert.equal(idx.spanCount, 2);
  assert.equal(idx.errorCount, 1);
  // 12..207 union 20..200 => 195ms wall clock, self = 15ms + 180ms
  assert.equal(idx.totalTime, 195 * MS);
  assert.equal(idx.selfTime, 195 * MS);

  const gw = rows.find((r) => r.service === 'api-gateway');
  assert.equal(gw.spanCount, 2);
  assert.equal(gw.errorCount, 0);
  assert.equal(gw.totalTime, 240 * MS);
});

test('overlapping spans in one service are not double counted', () => {
  const t = buildTrace([
    span('1111111111111111', '', 0, 100),
    span('2222222222222222', '1111111111111111', 10, 90),
  ]);
  assert.equal(serviceSummary(t)[0].totalTime, 100);
});

test('service rollup sums token usage from common GenAI and agent attributes', () => {
  const t = buildTrace([
    span('1111111111111111', '', 0, 100, { 'gen_ai.usage.input_tokens': 120, 'gen_ai.usage.output_tokens': 30 }),
    span('2222222222222222', '', 0, 80, { input_tokens: 20, output_tokens: 10 }),
  ]);
  const [row] = serviceSummary(t);
  assert.equal(row.inputTokens, 140);
  assert.equal(row.outputTokens, 40);
  assert.equal(row.totalTokens, 180);
});

test('trace stats report shape, depth, errors and slowest spans', () => {
  const t = buildTrace(parseTraceText(fixtureText('otlp.json')).spans);
  const stats = traceStats(t, computeCriticalPath(t), 3);
  assert.equal(stats.spanCount, 5);
  assert.equal(stats.serviceCount, 2);
  assert.equal(stats.depth, 4);
  assert.equal(stats.rootCount, 1);
  assert.equal(stats.orphanCount, 0);
  assert.equal(stats.errorCount, 0);
  assert.equal(stats.duration, 120 * MS);
  assert.equal(stats.slowest.length, 3);
  assert.equal(stats.slowest[0].name, 'INSERT orders');
  assert.ok(stats.slowest[0].selfTime >= stats.slowest[1].selfTime);
  assert.equal(stats.criticalPathTotal, 120 * MS);
});

test('error spans are counted from OTLP status codes', () => {
  const t = buildTrace(parseTraceText(fixtureText('otlp-collector.ndjson')).spans);
  const stats = traceStats(t, computeCriticalPath(t));
  assert.equal(stats.errorCount, 3);
});

test('formatDuration picks a readable unit', () => {
  assert.equal(formatDuration(0), '0ns');
  assert.equal(formatDuration(750), '750ns');
  assert.equal(formatDuration(1500), '1.5µs');
  assert.equal(formatDuration(2_000_000), '2ms');
  assert.equal(formatDuration(1_234_567), '1.23ms');
  assert.equal(formatDuration(2_500_000_000), '2.5s');
  assert.equal(formatDuration(90_000_000_000), '1m30s');
  assert.equal(formatDuration(NaN), '—');
});

test('formatPercent guards against zero and tiny shares', () => {
  assert.equal(formatPercent(1, 0), '0%');
  assert.equal(formatPercent(1, 1000000), '<0.1%');
  assert.equal(formatPercent(5, 10), '50%');
  assert.equal(formatPercent(1, 100), '1.0%');
});

function span(spanId, parentSpanId, startNs, endNs, attributes = {}) {
  return {
    traceId: 'a'.repeat(32),
    spanId,
    parentSpanId,
    name: `span-${spanId.slice(0, 4)}`,
    service: 'svc',
    kind: 'internal',
    startAbs: BigInt(startNs),
    endAbs: BigInt(endNs),
    statusCode: 'unset',
    statusMessage: '',
    attributes,
    resourceAttributes: {},
    events: [],
    links: [],
    raw: {},
  };
}

test('axis tick steps stay round and reasonably dense', async () => {
  const { tickStep, axisTicks } = await import('../src/render/waterfall.js');
  assert.equal(tickStep(100, 8), 10);
  assert.equal(tickStep(270e6, 8), 50e6);
  assert.equal(tickStep(1.84e9, 8), 200e6);
  assert.equal(tickStep(1e9, 8), 100e6);
  for (const span of [1, 37, 990, 12345, 270e6, 1.84e9, 3.6e12]) {
    const ticks = axisTicks({ start: 0, end: span }, 8);
    assert.ok(ticks.length >= 3 && ticks.length <= 12, `${span}ns -> ${ticks.length} ticks`);
    assert.ok(ticks.every((t) => t.pct >= 0 && t.pct <= 100));
  }
});
