#!/usr/bin/env node
// Inlines demo/*.json into demo/embedded.js.
//
// The app must work when index.html is opened straight from disk, where fetch()
// of a sibling file is blocked by the file:// origin rules. Embedding the demo
// traces in a module sidesteps that without adding a bundler. Run this after
// editing or adding a demo trace:
//
//   node tools/build-demos.mjs
//
// tests/demos.test.js fails if the generated file drifts from the JSON sources.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const demoDir = join(root, 'demo');

export const DEMO_META = {
  'healthy-checkout-otlp.json': {
    label: 'Healthy checkout',
    blurb: 'A five-service checkout that behaved. OTLP/JSON.',
  },
  'slow-database-query-jaeger.json': {
    label: 'Slow database query',
    blurb: 'One unindexed query plus an N+1 loop dominate the request. Jaeger JSON.',
  },
  'error-and-orphan-zipkin.json': {
    label: 'Error and orphaned span',
    blurb: 'A failing reservation, and an async follow-up whose parent is missing. Zipkin v2.',
  },
};

export function generate() {
  const files = readdirSync(demoDir)
    .filter((f) => f.endsWith('.json'))
    .sort();
  const entries = files.map((file) => {
    const meta = DEMO_META[file];
    if (!meta) throw new Error(`demo/${file} has no entry in DEMO_META (tools/build-demos.mjs)`);
    const text = readFileSync(join(demoDir, file), 'utf8');
    // Round-trip through the parser to guarantee the embedded copy is valid.
    JSON.parse(text);
    return {
      id: file.replace(/\.json$/, ''),
      file,
      label: meta.label,
      blurb: meta.blurb,
      text,
    };
  });

  const body = entries
    .map(
      (e) =>
        `  {\n` +
        `    id: ${JSON.stringify(e.id)},\n` +
        `    file: ${JSON.stringify(e.file)},\n` +
        `    label: ${JSON.stringify(e.label)},\n` +
        `    blurb: ${JSON.stringify(e.blurb)},\n` +
        `    text: ${JSON.stringify(e.text)},\n` +
        `  },`,
    )
    .join('\n');

  return (
    '// GENERATED FILE — do not edit by hand.\n' +
    '// Produced by `node tools/build-demos.mjs` from the JSON files in this directory.\n' +
    '// It exists so the demo traces are available when index.html is opened over file://,\n' +
    '// where fetching a sibling file is blocked.\n\n' +
    'export const DEMOS = [\n' +
    body +
    '\n];\n'
  );
}

const isMain = process.argv[1] && process.argv[1].endsWith('build-demos.mjs');
if (isMain) {
  const out = join(demoDir, 'embedded.js');
  writeFileSync(out, generate());
  console.log(`wrote ${out}`);
}
