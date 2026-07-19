#!/usr/bin/env node
// A terminal summary of a trace file, built on the same modules as the viewer.
//
//   node tools/trace-summary.mjs demo/slow-database-query-jaeger.json
//   cat trace.json | node tools/trace-summary.mjs
//
// Options:
//   --top N      how many slow spans to list (default 8)
//   --json       print the machine-readable summary instead of the table
//   --no-color   never emit ANSI colour (also honours NO_COLOR)

import { readFileSync } from 'node:fs';

import { parseTraceText } from '../src/parsers/detect.js';
import { buildTrace } from '../src/model.js';
import { computeCriticalPath } from '../src/criticalPath.js';
import { serviceSummary, traceStats, formatDuration, formatPercent } from '../src/stats.js';
import { shareableSubset } from '../src/export.js';

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const topIndex = args.indexOf('--top');
const top = topIndex >= 0 ? Number(args[topIndex + 1]) || 8 : 8;
const files = args.filter((a, i) => !a.startsWith('--') && !(topIndex >= 0 && i === topIndex + 1));

const useColor =
  !flags.has('--no-color') && !process.env.NO_COLOR && process.stdout.isTTY === true;
const dim = (s) => (useColor ? `[2m${s}[0m` : s);
const bold = (s) => (useColor ? `[1m${s}[0m` : s);
const red = (s) => (useColor ? `[31m${s}[0m` : s);

function readInput() {
  if (files.length) return readFileSync(files[0], 'utf8');
  if (process.stdin.isTTY) {
    console.error('usage: node tools/trace-summary.mjs <trace.json> [--top N] [--json]');
    process.exit(2);
  }
  return readFileSync(0, 'utf8');
}

function pad(text, width, right = false) {
  const s = String(text);
  const fill = ' '.repeat(Math.max(0, width - s.length));
  return right ? fill + s : s + fill;
}

function main() {
  const parsed = parseTraceText(readInput());
  const trace = buildTrace(parsed.spans);
  const cp = computeCriticalPath(trace);
  const stats = traceStats(trace, cp, top);

  if (flags.has('--json')) {
    process.stdout.write(`${JSON.stringify(shareableSubset(trace, cp), null, 2)}\n`);
    return;
  }

  const source = files[0] || '<stdin>';
  console.log(`${bold(source)}  ${dim(parsed.formatLabel)}`);
  console.log(
    `${dim('trace id')} ${trace.traceIds.join(', ') || '—'}   ` +
      `${dim('duration')} ${formatDuration(stats.duration)}   ` +
      `${dim('spans')} ${stats.spanCount}   ` +
      `${dim('services')} ${stats.serviceCount}   ` +
      `${dim('depth')} ${stats.depth}   ` +
      `${dim('errors')} ${stats.errorCount ? red(stats.errorCount) : 0}`,
  );

  for (const warning of trace.warnings) console.log(`\n${red('warning')} ${warning}`);

  console.log(`\n${bold('services')}`);
  console.log(dim(`  ${pad('service', 24)}${pad('spans', 7, true)}${pad('total', 12, true)}${pad('self', 12, true)}${pad('errors', 8, true)}`));
  for (const row of serviceSummary(trace)) {
    console.log(
      `  ${pad(row.service, 24)}${pad(row.spanCount, 7, true)}` +
        `${pad(formatDuration(row.totalTime), 12, true)}${pad(formatDuration(row.selfTime), 12, true)}` +
        `${pad(row.errorCount ? red(row.errorCount) : 0, 8, true)}`,
    );
  }

  console.log(`\n${bold(`slowest spans by self time (top ${stats.slowest.length})`)}`);
  for (const [i, span] of stats.slowest.entries()) {
    console.log(
      `  ${pad(`${i + 1}.`, 4)}${pad(formatDuration(span.selfTime), 10, true)} ` +
        `${pad(formatPercent(span.selfTime, trace.duration), 6, true)}  ` +
        `${span.statusCode === 'error' ? red(span.name) : span.name} ${dim(span.service)}`,
    );
  }

  console.log(
    `\n${bold('critical path')} ${formatDuration(cp.total)} ` +
      `${dim(`(${formatPercent(cp.total, trace.duration)} of the trace, ${cp.uids.size} spans)`)}`,
  );
  const path = [...cp.byUid.entries()].sort((a, b) => b[1] - a[1]).slice(0, top);
  for (const [uid, ns] of path) {
    const span = trace.byUid.get(uid);
    console.log(`  ${pad(formatDuration(ns), 10, true)} ${pad(formatPercent(ns, cp.total), 6, true)}  ${span.name} ${dim(span.service)}`);
  }
}

try {
  main();
} catch (err) {
  console.error(`${err.name}: ${err.message}`);
  process.exit(1);
}
