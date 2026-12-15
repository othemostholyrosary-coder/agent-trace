// Static checks on the browser bundle-free app: the DOM contract between
// src/ui.js and index.html, and the promise that nothing loads over the network.
//
// These cannot replace clicking around in a browser, but they catch the two
// mistakes that a no-bundler project makes silently: a renamed element id and a
// module path that only resolves on one of file:// or http://.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');

function sourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (entry.endsWith('.js')) out.push(full);
  }
  return out;
}

test('every element id used by the UI exists in index.html', () => {
  const ui = readFileSync(join(root, 'src', 'ui.js'), 'utf8');
  const ids = new Set();
  for (const m of ui.matchAll(/getElementById\(\s*['"]([\w-]+)['"]\s*\)/g)) ids.add(m[1]);
  for (const m of ui.matchAll(/byId\(\s*['"]([\w-]+)['"]\s*\)/g)) ids.add(m[1]);
  assert.ok(ids.size > 20, 'found the id lookups');
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `index.html is missing id="${id}"`);
  }
});

test('every data-role the renderers query exists in index.html', () => {
  const sources = sourceFiles(join(root, 'src')).map((f) => readFileSync(f, 'utf8')).join('\n');
  const roles = new Set([...sources.matchAll(/data-role="([\w-]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...roles].sort(), ['axis', 'grid', 'rows', 'spacer', 'viewport']);
  for (const role of roles) {
    assert.ok(html.includes(`data-role="${role}"`), `index.html is missing data-role="${role}"`);
  }
});

test('every relative import resolves on disk (file:// has no resolver)', () => {
  for (const file of [...sourceFiles(join(root, 'src')), join(root, 'demo', 'embedded.js')]) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const target = resolve(dirname(file), m[1]);
      assert.ok(existsSync(target), `${file}: import "${m[1]}" does not exist`);
      assert.ok(/\.(js|mjs)$/.test(m[1]), `${file}: import "${m[1]}" needs a file extension`);
    }
  }
});

test('trace UI does not inject trace data as HTML', () => {
  const sources = sourceFiles(join(root, 'src')).map((file) => readFileSync(file, 'utf8')).join('\n');
  assert.doesNotMatch(sources, /\.innerHTML\s*=/);
  assert.doesNotMatch(sources, /\.outerHTML\s*=/);
  assert.doesNotMatch(sources, /insertAdjacentHTML\s*\(/);
  assert.match(sources, /name\.textContent\s*=\s*span\.name/);
});

test('the page loads nothing from the network', () => {
  assert.ok(!/https?:\/\//.test(html.replace(/https?:\/\/www\.w3\.org[^"']*/g, '')),
    'index.html must not reference remote resources');
  const css = readFileSync(join(root, 'styles', 'app.css'), 'utf8');
  assert.ok(!/@import|url\(\s*['"]?https?:/.test(css), 'the stylesheet must not fetch anything');
  const sources = sourceFiles(join(root, 'src')).map((f) => readFileSync(f, 'utf8')).join('\n');
  assert.ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket|navigator\.sendBeacon/.test(sources),
    'the app must not make network requests');
});

test('the stylesheet defines both themes', () => {
  const css = readFileSync(join(root, 'styles', 'app.css'), 'utf8');
  assert.ok(css.includes('@media (prefers-color-scheme: dark)'));
  assert.ok(css.includes(':root[data-theme="dark"]'));
  assert.ok(css.includes(':root[data-theme="light"]'));
});

test('index.html loads the app as an ES module with a relative path', () => {
  assert.match(html, /<script type="module">/);
  assert.match(html, /from '\.\/src\/ui\.js'/);
  assert.match(html, /href="\.\/styles\/app\.css"/);
});

test('welcome screen labels agent OTLP JSON and explains timestamp limits', () => {
  assert.match(html, /Claude Code \/ Codex OTLP\/JSON/);
  assert.match(html, /Claude groups tool calls in one JSONL record/);
  assert.match(html, /Codex\s+records calls separately and can provide per-call starts/);
});
