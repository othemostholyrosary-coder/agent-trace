import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

export function fixtureText(name) {
  return readFileSync(join(here, 'fixtures', name), 'utf8');
}

export function fixtureJson(name) {
  return JSON.parse(fixtureText(name));
}

export function demoText(name) {
  return readFileSync(join(here, '..', 'demo', name), 'utf8');
}

export const MS = 1e6;
