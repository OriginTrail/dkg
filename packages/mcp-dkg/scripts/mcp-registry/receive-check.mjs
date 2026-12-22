// Usage: node receive-check.mjs <sha256> <version> <server.json>
// Read-only: fails unless <server.json> is byte for byte the listing that the
// validate job checked (its SHA-256) and is rendered for <version>. Used by
// .github/actions/receive-mcp-listing.
import { readFileSync } from 'node:fs';
import { assertRenderedFor, assertSha256 } from './manifest.mjs';

const [sha256, version, file] = process.argv.slice(2);
if (!sha256 || !version || !file) {
  console.error('usage: node receive-check.mjs <sha256> <version> <server.json>');
  process.exit(2);
}
const bytes = readFileSync(file);
assertSha256(bytes, sha256);
const npm = assertRenderedFor(JSON.parse(bytes.toString('utf8')), version);
console.log(`${file}: validated listing for ${version}, installs ${npm.identifier}@${npm.version}`);
