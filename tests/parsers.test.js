import test from 'node:test';
import assert from 'node:assert/strict';

import { fixtureJson, fixtureText } from './helpers.js';
import { parseOtlp, looksLikeOtlp } from '../src/parsers/otlp.js';
import { parseJaeger, looksLikeJaeger } from '../src/parsers/jaeger.js';
import { parseZipkin, looksLikeZipkin } from '../src/parsers/zipkin.js';
import { base64ToHex, normalizeId, anyValue, kvListToObject } from '../src/parsers/common.js';

test('base64ToHex decodes OTLP proto-JSON ids', () => {
  assert.equal(base64ToHex('W4qlotLIcugyHPNzCNad8g=='), '5b8aa5a2d2c872e8321cf37308d69df2');
  assert.equal(base64ToHex('BRWBvzy1XBM='), '051581bf3cb55c13');
});

test('normalizeId passes hex through and decodes base64', () => {
  assert.equal(normalizeId('051581BF3CB55C13'), '051581bf3cb55c13');
  assert.equal(normalizeId('BRWBvzy1XBM='), '051581bf3cb55c13');
  assert.equal(normalizeId(''), '');
  assert.equal(normalizeId(undefined), '');
});

test('anyValue decodes every AnyValue variant', () => {
  assert.equal(anyValue({ stringValue: 'x' }), 'x');
  assert.equal(anyValue({ boolValue: false }), false);
  assert.equal(anyValue({ intValue: '42' }), 42);
  assert.equal(anyValue({ doubleValue: 1.5 }), 1.5);
  assert.deepEqual(anyValue({ arrayValue: { values: [{ intValue: '1' }] } }), [1]);
  assert.deepEqual(
    anyValue({ kvlistValue: { values: [{ key: 'a', value: { stringValue: 'b' } }] } }),
    { a: 'b' },
  );
  // Ints beyond 2^53 keep full precision as strings rather than losing digits.
  assert.equal(anyValue({ intValue: '9007199254740993' }), '9007199254740993');
});

test('kvListToObject tolerates junk entries', () => {
  assert.deepEqual(kvListToObject([null, { key: 'a', value: { stringValue: '1' } }, {}]), {
    a: '1',
  });
  assert.deepEqual(kvListToObject(undefined), {});
});

// --- OTLP -------------------------------------------------------------------

test('OTLP parser reads spans, services, attributes, events and links', () => {
  const doc = fixtureJson('otlp.json');
  assert.ok(looksLikeOtlp(doc));
  const spans = parseOtlp(doc);
  assert.equal(spans.length, 5);

  const root = spans.find((s) => s.spanId === '051581bf3cb55c13');
  assert.equal(root.name, 'GET /checkout');
  assert.equal(root.service, 'frontend');
  assert.equal(root.kind, 'server');
  assert.equal(root.parentSpanId, '');
  assert.equal(root.statusCode, 'ok');
  assert.equal(root.startAbs, 1700000000000000000n);
  assert.equal(root.endAbs - root.startAbs, 120000000n);
  assert.equal(root.attributes['http.response.status_code'], 200);
  assert.equal(root.resourceAttributes['service.version'], '2.4.1');
  assert.equal(root.attributes['otel.scope.name'], '@opentelemetry/instrumentation-http');
  assert.equal(root.events.length, 1);
  assert.equal(root.events[0].name, 'session.resolved');
  assert.equal(root.events[0].attributes['session.cached'], true);

  const server = spans.find((s) => s.spanId === '3c191d03fa8be065');
  assert.equal(server.service, 'orders');
  assert.equal(server.kind, 'server', 'string SPAN_KIND_SERVER is understood');
  assert.deepEqual(server.attributes['order.item_ids'], ['sku-1', 'sku-2']);
  assert.equal(server.links.length, 1);
  assert.equal(server.links[0].spanId, 'aa11bb22cc33dd44');
});

test('OTLP parser handles base64 ids and string status codes', () => {
  const lines = fixtureText('otlp-collector.ndjson').trim().split('\n');
  const spans = parseOtlp(JSON.parse(lines[1]));
  assert.equal(spans.length, 1);
  assert.equal(spans[0].spanId, 'e3c4d5f607182930');
  assert.equal(spans[0].parentSpanId, 'd2b3c4e5f6071829');
  assert.equal(spans[0].traceId, '7d3efb1a90c24b558a6f0e2c11d4a730');
  assert.equal(spans[0].statusCode, 'error');
  assert.equal(spans[0].statusMessage, 'issuer declined');
  assert.equal(spans[0].attributes['payment.amount'], 41.9);
});

test('OTLP parser treats an all-zero parent id as a root', () => {
  const spans = parseOtlp({
    resourceSpans: [
      {
        resource: { attributes: [] },
        scopeSpans: [
          {
            spans: [
              {
                traceId: 'a'.repeat(32),
                spanId: 'b'.repeat(16),
                parentSpanId: '0000000000000000',
                name: 'x',
                startTimeUnixNano: '1',
                endTimeUnixNano: '2',
              },
            ],
          },
        ],
      },
    ],
  });
  assert.equal(spans[0].parentSpanId, '');
  assert.equal(spans[0].service, 'unknown_service');
});

// --- Jaeger -----------------------------------------------------------------

test('Jaeger parser maps processes, references, tags and logs', () => {
  const doc = fixtureJson('jaeger.json');
  assert.ok(looksLikeJaeger(doc));
  const spans = parseJaeger(doc);
  assert.equal(spans.length, 4);

  const root = spans.find((s) => s.spanId === 'a1b2c3d4e5f60718');
  assert.equal(root.service, 'api-gateway');
  assert.equal(root.parentSpanId, '');
  assert.equal(root.kind, 'server');
  // microseconds -> nanoseconds
  assert.equal(root.startAbs, 1700000000000000000n);
  assert.equal(root.endAbs - root.startAbs, 240000000n);
  assert.equal(root.resourceAttributes.hostname, 'gw-01');
  assert.equal(root.events[0].name, 'request.received');
  assert.equal(root.events[0].attributes['query.length'], 14);

  const child = spans.find((s) => s.spanId === 'c3d4e5f607182930');
  assert.equal(child.parentSpanId, 'b2c3d4e5f6071829', 'CHILD_OF wins over FOLLOWS_FROM');
  assert.equal(child.links.length, 1, 'FOLLOWS_FROM becomes a link');
  assert.equal(child.links[0].attributes['jaeger.ref_type'], 'FOLLOWS_FROM');
  assert.equal(child.service, 'search-index');
  assert.equal(child.attributes['index.shards'], 8);
  assert.equal(child.attributes['index.warm'], false);

  const failing = spans.find((s) => s.spanId === 'd4e5f60718293041');
  assert.equal(failing.statusCode, 'error');
  assert.equal(failing.statusMessage, 'shard 5 timed out');
});

test('Jaeger parser accepts a bare trace object', () => {
  const trace = fixtureJson('jaeger.json').data[0];
  assert.ok(looksLikeJaeger(trace));
  assert.equal(parseJaeger(trace).length, 4);
});

// --- Zipkin -----------------------------------------------------------------

test('Zipkin v2 parser maps endpoints, tags and annotations', () => {
  const doc = fixtureJson('zipkin.json');
  assert.ok(looksLikeZipkin(doc));
  const spans = parseZipkin(doc);
  assert.equal(spans.length, 4);

  const root = spans[0];
  assert.equal(root.service, 'edge');
  assert.equal(root.kind, 'server');
  assert.equal(root.startAbs, 1700000000000000000n);
  assert.equal(root.endAbs - root.startAbs, 90000000n);
  assert.equal(root.events[0].name, 'ws');
  assert.equal(root.attributes['net.host.ip'], '10.1.0.7');

  const client = spans[1];
  assert.equal(client.attributes['peer.service'], 'basket');

  const shared = spans[2];
  assert.equal(shared.service, 'basket');
  assert.equal(shared.attributes['zipkin.shared'], true);

  const db = spans[3];
  assert.equal(db.statusCode, 'error', 'a string `error` tag marks the span failed');
  assert.equal(db.statusMessage, 'connection reset by peer');
});

test('Zipkin parser flattens the list-of-lists shape', () => {
  const doc = fixtureJson('zipkin.json');
  assert.equal(parseZipkin([doc.slice(0, 2), doc.slice(2)]).length, 4);
});

test('http 5xx marks a Zipkin span as an error', () => {
  const spans = parseZipkin([
    {
      traceId: 'a'.repeat(16),
      id: 'b'.repeat(16),
      name: 'x',
      timestamp: 1,
      duration: 1,
      localEndpoint: { serviceName: 's' },
      tags: { 'http.status_code': '503' },
    },
  ]);
  assert.equal(spans[0].statusCode, 'error');
});
