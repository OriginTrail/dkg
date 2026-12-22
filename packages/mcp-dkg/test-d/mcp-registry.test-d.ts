// Compile-time contract for the MCP Registry release scripts
// (scripts/mcp-registry/*.d.mts).
import { checkInitialize } from '../scripts/mcp-registry/initialize-check.mjs';
import { renderServerJson } from '../scripts/mcp-registry/manifest.mjs';

void checkInitialize({ command: 'npx', args: ['--yes', 'pkg@1.0.0'], env: { DKG_HOME: '/tmp' }, timeoutMs: 1_000 });

// @ts-expect-error misspelled option
void checkInitialize({ command: 'npx', timeoutMS: 1_000 });

// @ts-expect-error command is required
void checkInitialize({ args: [] });

const { npmSpec } = renderServerJson({ name: 'io.github.example/x', packages: [] }, '1.0.0');
const spec: string = npmSpec;
void spec;

// @ts-expect-error a listing needs a name
renderServerJson({ packages: [] }, '1.0.0');
