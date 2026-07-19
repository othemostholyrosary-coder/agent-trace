import test from 'node:test';
import assert from 'node:assert/strict';

import { fixtureText, MS } from './helpers.js';
import { parseTraceText } from '../src/parsers/detect.js';
import { buildTrace } from '../src/model.js';
import { computeCriticalPath } from '../src/criticalPath.js';

function cpOf(spans) {
  const t = buildTrace(spans);
  return { trace: t, cp: computeCriticalPath(t) };
}

function nameMap(trace, cp) {
  const out = {};
  for (const [uid, ns] of cp.byUid) out[trace.byUid.get(uid).name] = ns;
  return out;
}

test('critical path covers the whole root span exactly once', () => {
  const { trace: t, cp } = cpOf(parseTraceText(fixtureText('critical-path.json')).spans);
  assert.equal(cp.total, 100 * MS);
  assert.equal(cp.total, t.roots[0].duration);
  for (let i = 1; i < cp.segments.length; i++) {
    assert.ok(cp.segments[i].start >= cp.segments[i - 1].end, 'segments never overlap');
  }
});

test('critical path attributes time to the right spans', () => {
  // Layout (ms):
  //   handle-request  0..100
  //     auth-check     0..30
  //     fanout        10..90
  //       fetch-profile 15..40
  //       fetch-orders  45..85
  //     emit-metric   20..25
  const { trace: t, cp } = cpOf(parseTraceText(fixtureText('critical-path.json')).spans);
  assert.deepEqual(nameMap(t, cp), {
    'handle-request': 10 * MS, // 90..100, after fanout returned
    fanout: 15 * MS, // 10..15, 40..45 and 85..90
    'fetch-orders': 40 * MS, // 45..85
    'fetch-profile': 25 * MS, // 15..40
    'auth-check': 10 * MS, // 0..10, clamped: it overhangs the cursor
  });
  assert.ok(!cp.uids.has(t.spans.find((s) => s.name === 'emit-metric').uid));
});

test('a fire-and-forget child that outlives its parent does not distort the path', () => {
  const { trace: t, cp } = cpOf([
    span('1111111111111111', '', 0, 100),
    span('2222222222222222', '1111111111111111', 10, 300), // outlives the root
    span('3333333333333333', '1111111111111111', 20, 90),
  ]);
  assert.equal(cp.total, 100);
  const named = nameMap(t, cp);
  // The overhanging child is clamped to the root's window (10..100).
  assert.equal(named['span-2222'], 90);
  assert.equal(named['span-1111'], 10); // 0..10 only
  assert.equal(named['span-3333'], undefined);
});

test('sequential children each take their own slice', () => {
  const { trace: t, cp } = cpOf([
    span('1111111111111111', '', 0, 100),
    span('2222222222222222', '1111111111111111', 10, 40),
    span('3333333333333333', '1111111111111111', 50, 90),
  ]);
  assert.deepEqual(nameMap(t, cp), {
    'span-1111': 30, // 0..10, 40..50 and 90..100
    'span-2222': 30,
    'span-3333': 40,
  });
});

test('with fully concurrent children only the blocking one is on the path', () => {
  const { trace: t, cp } = cpOf([
    span('1111111111111111', '', 0, 100),
    span('2222222222222222', '1111111111111111', 5, 95), // the one being waited on
    span('3333333333333333', '1111111111111111', 5, 60),
    span('4444444444444444', '1111111111111111', 5, 40),
  ]);
  assert.deepEqual(nameMap(t, cp), { 'span-1111': 10, 'span-2222': 90 });
});

test('a leaf-only trace puts everything on the root', () => {
  const { trace: t, cp } = cpOf([span('1111111111111111', '', 0, 42)]);
  assert.deepEqual(nameMap(t, cp), { 'span-1111': 42 });
});

test('the critical path follows the root that ends last', () => {
  const { trace: t, cp } = cpOf([
    span('1111111111111111', '', 0, 50),
    span('2222222222222222', '', 20, 200),
  ]);
  assert.equal(cp.rootUid, t.spans[1].uid);
  assert.equal(cp.total, 180);
});

test('zero-duration spans do not create segments', () => {
  const { cp } = cpOf([
    span('1111111111111111', '', 0, 100),
    span('2222222222222222', '1111111111111111', 50, 50),
  ]);
  assert.equal(cp.total, 100);
  assert.equal(cp.uids.size, 1);
});

test('critical path on the real Jaeger fixture reaches the slow leaf', () => {
  const { trace: t, cp } = cpOf(parseTraceText(fixtureText('jaeger.json')).spans);
  const leaf = t.spans.find((s) => s.name === 'shard.scan');
  assert.ok(cp.uids.has(leaf.uid));
  assert.equal(cp.byUid.get(leaf.uid), 180 * MS);
  assert.equal(cp.total, 240 * MS);
});

test('deep chains do not blow the stack budget', () => {
  const spans = [span('0'.repeat(16), '', 0, 20000)];
  for (let i = 1; i < 2000; i++) {
    spans.push(
      span(String(i).padStart(16, '0'), String(i - 1).padStart(16, '0'), i, 20000 - i),
    );
  }
  const { cp } = cpOf(spans);
  assert.equal(cp.total, 20000);
  assert.equal(cp.uids.size, 2000);
});

function span(spanId, parentSpanId, startNs, endNs) {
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
    attributes: {},
    resourceAttributes: {},
    events: [],
    links: [],
    raw: {},
  };
}
