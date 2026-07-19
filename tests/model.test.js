import test from 'node:test';
import assert from 'node:assert/strict';

import { fixtureText, MS } from './helpers.js';
import { parseTraceText } from '../src/parsers/detect.js';
import { buildTrace, unionLength } from '../src/model.js';

function trace(fixture) {
  return buildTrace(parseTraceText(fixtureText(fixture)).spans);
}

test('unionLength merges overlapping and touching intervals', () => {
  assert.equal(unionLength([]), 0);
  assert.equal(unionLength([[0, 10]]), 10);
  assert.equal(unionLength([[0, 10], [5, 15]]), 15);
  assert.equal(unionLength([[0, 10], [10, 20]]), 20);
  assert.equal(unionLength([[0, 10], [20, 30]]), 20);
  assert.equal(unionLength([[0, 100], [10, 20]]), 100);
});

test('builds a parent/child tree with depth-first ordering', () => {
  const t = trace('otlp.json');
  assert.equal(t.spans.length, 5);
  assert.equal(t.roots.length, 1);
  assert.equal(t.roots[0].name, 'GET /checkout');

  assert.deepEqual(
    t.order.map((s) => `${'  '.repeat(s.depth)}${s.name}`),
    [
      'GET /checkout',
      '  POST /orders',
      '    POST /orders',
      '      cache GET cart:u-88213',
      '      INSERT orders',
    ],
  );
  assert.deepEqual(t.services, ['frontend', 'orders']);
  assert.equal(t.traceIds.length, 1);
});

test('span timings are stored as exact offsets from the trace origin', () => {
  const t = trace('otlp.json');
  assert.equal(t.startAbs, 1700000000000000000n);
  assert.equal(t.duration, 120 * MS);
  const root = t.order[0];
  assert.equal(root.start, 0);
  assert.equal(root.duration, 120 * MS);
  const db = t.spans.find((s) => s.name === 'INSERT orders');
  assert.equal(db.start, 20 * MS);
  assert.equal(db.duration, 75 * MS);
});

test('self time subtracts the union of child intervals, not their sum', () => {
  const t = trace('otlp.json');
  const server = t.spans.find((s) => s.spanId === '3c191d03fa8be065');
  // 12ms..108ms with children 15..18 and 20..95 => 96 - (3 + 75) = 18ms
  assert.equal(server.duration, 96 * MS);
  assert.equal(server.selfTime, 18 * MS);

  const leaf = t.spans.find((s) => s.name === 'INSERT orders');
  assert.equal(leaf.selfTime, leaf.duration);
});

test('self time clamps children that escape the parent window', () => {
  const t = buildTrace([
    span('1111111111111111', '', 0, 100),
    span('2222222222222222', '1111111111111111', 50, 200),
  ]);
  const parent = t.byUid.get('1111111111111111');
  // The child overlaps only 50..100 of the parent.
  assert.equal(parent.selfTime, 50);
});

test('orphaned spans are detected, kept, and reported', () => {
  const t = trace('orphaned.json');
  assert.equal(t.orphans.length, 1);
  const orphan = t.orphans[0];
  assert.equal(orphan.name, 'send-receipt-email');
  assert.equal(orphan.parentSpanId, 'ffffffffffffffff');
  assert.equal(orphan.orphaned, true);
  assert.equal(orphan.parentUid, null);

  // It still renders: an orphan becomes a root, and keeps its own subtree.
  assert.equal(t.roots.length, 2);
  assert.equal(t.order.length, 4);
  assert.equal(t.byUid.get(orphan.childUids[0]).name, 'smtp send');
  assert.ok(t.warnings.some((w) => /orphaned span/.test(w)));
});

test('non-orphaned traces produce no orphan warning', () => {
  const t = trace('otlp.json');
  assert.equal(t.orphans.length, 0);
  assert.equal(t.warnings.length, 0);
});

test('Zipkin shared client/server spans are nested rather than merged', () => {
  const t = trace('zipkin.json');
  assert.equal(t.spans.length, 4);
  assert.equal(t.roots.length, 1);
  const client = t.spans.find((s) => s.service === 'edge' && s.name === 'basket.get');
  const server = t.spans.find((s) => s.service === 'basket' && s.name === 'basket.get');
  assert.equal(server.parentUid, client.uid);
  // The DB span points at the shared id. It was emitted by the callee, so it
  // must attach to the innermost copy — otherwise the callee's self time
  // exceeds its wall-clock time.
  const db = t.spans.find((s) => s.name === 'select items');
  assert.equal(db.parentUid, server.uid);
  assert.equal(server.selfTime, server.duration - db.duration);
  assert.equal(t.orphans.length, 0);
});

test('parent cycles are broken instead of hanging the tree walk', () => {
  const t = buildTrace([
    span('1111111111111111', '2222222222222222', 0, 100),
    span('2222222222222222', '1111111111111111', 10, 50),
  ]);
  assert.ok(t.roots.length >= 1);
  assert.equal(t.order.length, 2);
  assert.ok(t.warnings.some((w) => /Cycle detected/.test(w)));
});

test('handles a span that ends before it starts', () => {
  const t = buildTrace([span('1111111111111111', '', 100, 50)]);
  assert.equal(t.spans[0].duration, 0);
});

test('buildTrace refuses empty input', () => {
  assert.throws(() => buildTrace([]), /at least one span/);
});

test('handles 10k spans quickly', () => {
  const spans = [span('0'.repeat(15) + '0', '', 0, 1e9)];
  for (let i = 1; i < 10000; i++) {
    spans.push(span(String(i).padStart(16, '0'), '0'.repeat(16), i * 1000, i * 1000 + 5000));
  }
  const started = Date.now();
  const t = buildTrace(spans);
  assert.equal(t.order.length, 10000);
  assert.ok(Date.now() - started < 4000, 'tree building stays well under a second in practice');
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
