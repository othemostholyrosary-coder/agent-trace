import test from 'node:test';
import assert from 'node:assert/strict';

import { fixtureText } from './helpers.js';
import { parseTraceText, detectFormat, parseJsonOrNdjson } from '../src/parsers/detect.js';
import { ParseError } from '../src/parsers/common.js';

test('detects OTLP/JSON', () => {
  const result = parseTraceText(fixtureText('otlp.json'));
  assert.equal(result.format, 'otlp-json');
  assert.equal(result.spans.length, 5);
});

test('detects Jaeger JSON', () => {
  const result = parseTraceText(fixtureText('jaeger.json'));
  assert.equal(result.format, 'jaeger-json');
  assert.equal(result.spans.length, 4);
});

test('detects Zipkin JSON v2', () => {
  const result = parseTraceText(fixtureText('zipkin.json'));
  assert.equal(result.format, 'zipkin-json');
  assert.equal(result.spans.length, 4);
});

test('detects collector file-exporter NDJSON and concatenates the documents', () => {
  const result = parseTraceText(fixtureText('otlp-collector.ndjson'));
  assert.equal(result.format, 'otlp-ndjson');
  assert.equal(result.documentCount, 2);
  assert.equal(result.spans.length, 3);
  assert.deepEqual(
    [...new Set(result.spans.map((s) => s.service))].sort(),
    ['checkout', 'payments'],
  );
});

test('NDJSON with trailing blank lines and CRLF still parses', () => {
  const text = fixtureText('otlp-collector.ndjson').replace(/\n/g, '\r\n') + '\r\n\r\n';
  assert.equal(parseTraceText(text).spans.length, 3);
});

test('parseJsonOrNdjson prefers a single document when the whole text is valid JSON', () => {
  const { documents, ndjson } = parseJsonOrNdjson('{"a":1}');
  assert.equal(ndjson, false);
  assert.deepEqual(documents, [{ a: 1 }]);
});

test('rejects empty input', () => {
  assert.throws(() => parseTraceText('   '), ParseError);
});

test('rejects malformed JSON with a useful message', () => {
  assert.throws(() => parseTraceText('{not json'), /not valid JSON/);
});

test('rejects a JSON document that is not a known trace format', () => {
  assert.throws(() => parseTraceText('{"hello":"world"}'), /Unrecognised trace format/);
  assert.throws(() => detectFormat([{ hello: 'world' }]), ParseError);
});

test('rejects a well-formed trace document containing no spans', () => {
  assert.throws(
    () => parseTraceText('{"resourceSpans":[{"resource":{},"scopeSpans":[{"spans":[]}]}]}'),
    /No spans found/,
  );
});
