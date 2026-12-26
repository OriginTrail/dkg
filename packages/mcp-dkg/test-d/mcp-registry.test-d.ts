// Compile-time contract for the MCP Registry release scripts
// (scripts/mcp-registry/*.mjs, checked JSDoc).
import { checkInitialize } from '../scripts/mcp-registry/initialize-check.mjs';
import { assertRenderedFor, readReleaseTarget, renderServerJson } from '../scripts/mcp-registry/manifest.mjs';

void checkInitialize({ command: 'npx', args: ['--yes', 'pkg@1.0.0'], env: { DKG_HOME: '/tmp' }, cwd: '/tmp', timeoutMs: 1_000 });

// @ts-expect-error misspelled option
void checkInitialize({ command: 'npx', timeoutMS: 1_000 });

// @ts-expect-error command is required
void checkInitialize({ args: [] });

void checkInitialize({ command: 'npx' }).then((info) => {
  const name: string = info.name;
  void name;
});

// A rendered listing has its versions filled in and exactly one package.
const { listing, target } = renderServerJson({ name: 'io.github.example/x', packages: [] }, '1.0.0');
const listingVersion: string = listing.version;
const packageVersion: string = listing.packages[0].version;
const packageCount: 1 = listing.packages.length;
void [listingVersion, packageVersion, packageCount];

// Every release step gets the same target, with a required version.
const fields: [string, string, string] = [target.identifier, target.version, target.spec];
const received: string = assertRenderedFor(listing, '1.0.0').spec;
const fromFile: typeof target = readReleaseTarget('server.json');
void [fields, received, fromFile];

// @ts-expect-error a listing needs a name
renderServerJson({ packages: [] }, '1.0.0');
