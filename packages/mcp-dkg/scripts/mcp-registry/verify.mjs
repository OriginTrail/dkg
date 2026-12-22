// Usage: node verify.mjs <version> <server.json>
// Read-only: fails unless <server.json> is the listing render.mjs produces
// for <version>. Prints the npm package it installs.
import { readFileSync } from 'node:fs';
import { assertRenderedFor } from './manifest.mjs';

const [version, file] = process.argv.slice(2);
if (!version || !file) {
  console.error('usage: node verify.mjs <version> <server.json>');
  process.exit(2);
}
console.log(`${file}: rendered for ${version}, installs ${assertRenderedFor(JSON.parse(readFileSync(file, 'utf8')), version)}`);
