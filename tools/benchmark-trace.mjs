import { performance } from 'node:perf_hooks';
import { buildTrace } from '../src/model.js';

const count = Number.parseInt(process.argv[2] || '10000', 10);
if (!Number.isSafeInteger(count) || count < 1) {
  console.error('Usage: node tools/benchmark-trace.mjs [positive span count]');
  process.exit(2);
}

const origin = 1_700_000_000_000_000_000n;
const input = Array.from({ length: count }, (_, index) => {
  const startAbs = origin + BigInt(index) * 1_000_000n;
  return {
    traceId: 'benchmark-trace',
    spanId: `span-${index}`,
    parentSpanId: index === 0 ? '' : `span-${Math.floor((index - 1) / 2)}`,
    name: `span-${index}`,
    service: index % 7 === 0 ? 'worker' : 'api',
    kind: 'internal',
    startAbs,
    endAbs: startAbs + 2_000_000n,
    statusCode: 'unset',
    statusMessage: '',
    attributes: { index },
    resourceAttributes: {},
    events: [],
    links: [],
  };
});

const rounds = 7;
const warmups = 2;
const samples = [];
for (let round = 0; round < rounds + warmups; round += 1) {
  const start = performance.now();
  const trace = buildTrace(input);
  const elapsed = performance.now() - start;
  if (trace.spans.length !== count) throw new Error(`Expected ${count} spans, got ${trace.spans.length}`);
  if (round >= warmups) samples.push(elapsed);
}

samples.sort((a, b) => a - b);
const medianMs = samples[Math.floor(samples.length / 2)];
console.log(`buildTrace: ${count.toLocaleString()} spans, ${rounds} measured rounds, median ${medianMs.toFixed(2)} ms (${Math.round(count / (medianMs / 1000)).toLocaleString()} spans/s)`);
console.log(`Node ${process.version}; benchmark result is hardware/runtime specific, not a universal guarantee.`);
