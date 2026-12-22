// Compile-time contract for the MCP Registry release scripts
// (scripts/mcp-registry/*.mjs, checked JSDoc).
import { checkInitialize } from '../scripts/mcp-registry/initialize-check.mjs';
import { assertRenderedFor, renderServerJson } from '../scripts/mcp-registry/manifest.mjs';

void checkInitialize({ command: 'npx', args: ['--yes', 'pkg@1.0.0'], env: { DKG_HOME: '/tmp' }, timeoutMs: 1_000 });

// @ts-expect-error misspelled option
void checkInitialize({ command: 'npx', timeoutMS: 1_000 });

// @ts-expect-error command is required
void checkInitialize({ args: [] });

void checkInitialize({ command: 'npx' }).then((info) => {
  const name: string = info.name;
  void name;
});

// A rendered listing has its versions and packages filled in.
const { listing, npm, npmSpec } = renderServerJson({ name: 'io.github.example/x', packages: [] }, '1.0.0');
const listingVersion: string = listing.version;
const packageVersions: string[] = listing.packages.map((p) => p.version);
const npmName: string = npm.identifier;
const spec: string = npmSpec;
void [listingVersion, packageVersions, npmName, spec];

const received: string = assertRenderedFor(listing, '1.0.0').version;
void received;

// @ts-expect-error a listing needs a name
renderServerJson({ packages: [] }, '1.0.0');
