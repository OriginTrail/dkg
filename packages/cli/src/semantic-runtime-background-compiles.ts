import type { DKGAgent } from '@origintrail-official/dkg-agent';
import type { SemanticProgramBinding } from '@origintrail-official/dkg-semantic-runtime';
import { validateTypeScriptProgram } from './semantic-runtime-typescript-execution.js';
import type { ConfiguredSemanticRuntimeService, StoredSemanticProgram } from './semantic-runtime-types.js';

/** A TypeScript host, as compiling needs it. */
type Compiler = Pick<NonNullable<ConfiguredSemanticRuntimeService['typescript']>, 'compile'>;

/** Each host's last background compile, settled or not: the next one waits for it. */
const turns = new WeakMap<Compiler, Promise<void>>();

/**
 * `source` compiled by `host` in the background, ahead of any run: one such compile at a time on each host, after
 * those asked of it before. A host compiles two at once, so a background compile never finds it busy, and one is left
 * for a run. Hosts never wait for each other's. A compile whose `signal` stopped while it waited never starts.
 */
export function compileInBackground(host: Compiler, source: string, signal?: AbortSignal): ReturnType<Compiler['compile']> {
  const turn = (turns.get(host) ?? Promise.resolve()).then(() => {
    signal?.throwIfAborted();
    return host.compile(source);
  });
  turns.set(host, turn.then(() => undefined, () => undefined));
  return turn;
}

/**
 * The Graph Computer's checks of a program before a run (`validateTypeScriptProgram`), made ahead of any run: the
 * source is read and checked at once, beside others', and only its compile waits its turn on its host
 * (`compileInBackground`).
 */
export function validateTypeScriptProgramInBackground(
  agent: DKGAgent,
  runtime: { typescript?: Compiler },
  binding: SemanticProgramBinding,
  signal?: AbortSignal,
): Promise<StoredSemanticProgram> {
  const host = runtime.typescript;
  const compiler = host ? { typescript: { compile: (source: string) => compileInBackground(host, source, signal) } } : {};
  return validateTypeScriptProgram(agent, compiler, binding, async () => {});
}
