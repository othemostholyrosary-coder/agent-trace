// End-to-end sanity: every bundled demo and fixture must survive the real
// pipeline (detect -> parse -> build tree -> critical path -> stats), and the
// generated demo/embedded.js must match the JSON files it was built from.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { parseTraceText } from '../src/parsers/detect.js';
import { buildTrace } from '../src/model.js';
import { computeCriticalPath } from '../src/criticalPath.js';
import { serviceSummary, traceStats } from '../src/stats.js';
import { shareableSubset, buildSvg, esc } from '../src/export.js';
import { DEMOS } from '../demo/embedded.js';
import { generate } from '../tools/build-demos.mjs';
import { CONCEPTS } from '../src/concepts.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('demo/embedded.js is in sync with demo/*.json', () => {
  const onDisk = readFileSync(join(root, 'demo', 'embedded.js'), 'utf8');
  assert.equal(
    onDisk,
    generate(),
    'run `node tools/build-demos.mjs` after changing a demo trace',
  );
});

test('every demo trace renders end to end', () => {
  assert.equal(DEMOS.length, 3);
  for (const demo of DEMOS) {
    const parsed = parseTraceText(demo.text);
    const trace = buildTrace(parsed.spans);
    const cp = computeCriticalPath(trace);
    const stats = traceStats(trace, cp);

    assert.ok(stats.spanCount > 0, `${demo.file}: has spans`);
    assert.ok(trace.duration > 0, `${demo.file}: has a duration`);
    assert.equal(trace.order.length, trace.spans.length, `${demo.file}: every span is ordered`);
    assert.ok(cp.total > 0, `${demo.file}: has a critical path`);
    assert.ok(cp.total <= trace.duration, `${demo.file}: critical path fits in the trace`);
    for (const row of serviceSummary(trace)) {
      assert.ok(row.selfTime >= 0 && row.totalTime > 0, `${demo.file}: sane service rollup`);
      // A service cannot spend more time on its own work than it was active
      // for. This caught shared Zipkin spans adopting the wrong children.
      assert.ok(
        row.selfTime <= row.totalTime,
        `${demo.file}: ${row.service} self time (${row.selfTime}) exceeds its wall time (${row.totalTime})`,
      );
    }
    for (const span of trace.spans) {
      assert.ok(span.selfTime >= 0, `${demo.file}: ${span.name} has non-negative self time`);
      assert.ok(span.selfTime <= span.duration, `${demo.file}: ${span.name} self <= total`);
    }
    // The redacted summary must not carry attributes or raw payloads.
    const subset = JSON.stringify(shareableSubset(trace, cp));
    assert.ok(!subset.includes('attributes'));
    assert.ok(!subset.includes('"raw"'));
  }
});

test('the demo set covers the intended scenarios', () => {
  const byId = Object.fromEntries(
    DEMOS.map((d) => {
      const trace = buildTrace(parseTraceText(d.text).spans);
      return [d.id, { trace, cp: computeCriticalPath(trace) }];
    }),
  );

  const healthy = byId['healthy-checkout-otlp'];
  assert.equal(healthy.trace.spans.filter((s) => s.statusCode === 'error').length, 0);
  assert.equal(healthy.trace.orphans.length, 0);
  assert.ok(healthy.trace.services.length >= 4);

  const slow = byId['slow-database-query-jaeger'];
  const slowest = traceStats(slow.trace, slow.cp).slowest[0];
  assert.equal(slowest.name, 'SELECT orders_by_month');
  assert.ok(slowest.selfTime / slow.trace.duration > 0.5, 'one query dominates the trace');

  const broken = byId['error-and-orphan-zipkin'];
  assert.ok(broken.trace.orphans.length >= 1);
  assert.ok(broken.trace.spans.filter((s) => s.statusCode === 'error').length >= 2);
});

test('every fixture parses through the public entry point', () => {
  const dir = join(root, 'tests', 'fixtures');
  const files = readdirSync(dir);
  assert.ok(files.length >= 5);
  for (const file of files) {
    const parsed = parseTraceText(readFileSync(join(dir, file), 'utf8'));
    const trace = buildTrace(parsed.spans);
    assert.ok(trace.spans.length > 0, `${file}: parsed to spans`);
    computeCriticalPath(trace);
  }
});

test('SVG export produces well-formed, escaped markup', () => {
  const trace = buildTrace(
    parseTraceText(readFileSync(join(root, 'demo', 'healthy-checkout-otlp.json'), 'utf8')).spans,
  );
  const cp = computeCriticalPath(trace);
  const svg = buildSvg({
    rows: trace.order,
    colors: new Map(trace.services.map((s) => [s, '#336699'])),
    view: { start: 0, end: trace.duration },
    cp,
    showCritical: true,
    trace,
    title: 'demo <trace> & "quotes"',
  });
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.trimEnd().endsWith('</svg>'));
  assert.ok(svg.includes('demo &lt;trace&gt; &amp; &quot;quotes&quot;'));
  assert.ok(!/<text[^>]*>[^<]*<script/.test(svg));
  // One bar per row, plus the critical-path overlay segments.
  assert.ok(svg.split('<rect').length > trace.order.length);
});

test('esc neutralises markup characters', () => {
  assert.equal(esc('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;');
});

test('every concept popover has a body and one site link', () => {
  const allowed = /^https:\/\/www\.distributed-tracing\.com\/[a-z0-9-]+\//;
  for (const [id, concept] of Object.entries(CONCEPTS)) {
    assert.ok(concept.title, `${id}: has a title`);
    assert.ok(concept.body.length > 80, `${id}: explains something`);
    assert.match(concept.href, allowed, `${id}: links to a site article`);
    assert.ok(concept.href.endsWith('/'), `${id}: link ends with a slash`);
    assert.ok(concept.linkText, `${id}: link has text`);
  }
});

test('the terminal summary tool runs against every demo', async () => {
  const { execFileSync } = await import('node:child_process');
  for (const demo of DEMOS) {
    const out = execFileSync(
      process.execPath,
      [join(root, 'tools', 'trace-summary.mjs'), join(root, 'demo', demo.file), '--top', '3'],
      { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } },
    );
    assert.match(out, /services/);
    assert.match(out, /critical path/);
    assert.match(out, /slowest spans by self time/);
  }
  const json = execFileSync(
    process.execPath,
    [join(root, 'tools', 'trace-summary.mjs'), join(root, 'demo', DEMOS[0].file), '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(JSON.parse(json).generator, 'trace-waterfall-viewer');
});

test('the summary tool exits non-zero on unusable input', async () => {
  const { execFileSync } = await import('node:child_process');
  assert.throws(() =>
    execFileSync(process.execPath, [join(root, 'tools', 'trace-summary.mjs'), '--json'], {
      input: '{"nope":1}',
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  );
});
