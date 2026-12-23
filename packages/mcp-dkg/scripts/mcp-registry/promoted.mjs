// Usage: node promoted.mjs <server.json>
// Fails unless the npm version the listing installs is on "latest".
import { readFileSync } from 'node:fs';
import { requirePromoted } from './require-promoted.mjs';

const [file] = process.argv.slice(2);
if (!file) {
  console.error('usage: node promoted.mjs <server.json>');
  process.exit(2);
}
await requirePromoted(JSON.parse(readFileSync(file, 'utf8')));
