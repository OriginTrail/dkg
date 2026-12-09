import type { RegisteredContextGraphAuthority } from './registered-context-graph-authority.js';

declare const registeredPublicMetadataAuthority: unique symbol;
/** Process-local evidence issued from the canonical registered-authority result. */
export interface RegisteredPublicMetadataAuthority {
  readonly [registeredPublicMetadataAuthority]: true;
}
interface Binding { readonly contextGraphId: string; readonly onChainId: string }
const bindings = new WeakMap<object, Binding>();

/** Internal projection; private/unavailable registration cannot mint this evidence. */
export function projectRegisteredPublicMetadataAuthority(
  contextGraphId: string,
  authority: Extract<RegisteredContextGraphAuthority, { kind: 'public' }>,
): RegisteredPublicMetadataAuthority {
  const evidence = Object.freeze({}) as RegisteredPublicMetadataAuthority;
  bindings.set(evidence, Object.freeze({ contextGraphId, onChainId: authority.onChainId.toString(10) }));
  return evidence;
}

/** Structural copies, persisted JSON and Worker-cloned objects convey no authority. */
export function readRegisteredPublicMetadataAuthority(evidence: unknown): Binding | undefined {
  return typeof evidence === 'object' && evidence !== null ? bindings.get(evidence) : undefined;
}
