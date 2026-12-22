// Usage: node render.mjs <version> <server.json> <out.json>
// Writes <version> into every version field and checks the result.
import { readFileSync, writeFileSync } from 'node:fs';
import { assertVersions, npmPackageSpec, renderServerJson } from './manifest.mjs';

const [version, input, output] = process.argv.slice(2);
if (!version || !input || !output) {
  console.error('usage: node render.mjs <version> <server.json> <out.json>');
  process.exit(2);
}
const rendered = renderServerJson(JSON.parse(readFileSync(input, 'utf8')), version);
assertVersions(rendered, version);
writeFileSync(output, `${JSON.stringify(rendered, null, 2)}\n`);
console.log(`${output}: listing ${rendered.version}, installs ${npmPackageSpec(rendered)}`);
