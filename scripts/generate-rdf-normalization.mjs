// Workspace ownership: validate or regenerate both runtimes from one policy.
import { ts, py, syncGeneratedPolicy } from '../packages/rdf-utils/scripts/object-normalization-policy.mjs';
const check = process.argv.includes('--check');
syncGeneratedPolicy(new URL('../packages/rdf-utils/src/object-normalization.generated.ts', import.meta.url), ts, check);
syncGeneratedPolicy(new URL('../packages/adapter-hermes/hermes-plugin/rdf_object_normalization.py', import.meta.url), py, check);
