// Leaf compilation depends only on the TypeScript artifact.
import { ts, syncGeneratedPolicy } from './object-normalization-policy.mjs';
syncGeneratedPolicy(new URL('../src/object-normalization.generated.ts', import.meta.url), ts, process.argv.includes('--check'));
