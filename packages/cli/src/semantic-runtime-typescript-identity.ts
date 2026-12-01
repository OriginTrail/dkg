import type { ViewQuerySemantics } from '@origintrail-official/dkg-core';
import { hashParts } from './semantic-runtime-values.js';

/**
 * Identity shared by execution admission and delegated native callbacks. Query semantics its caller pinned are part of
 * it, so a run under others never shares its execution; unpinned, it is as before.
 */
export function typeScriptInvocationIdentity(digest: string, caller: string, canonicalInputs: string, ancestors: string[] = [],
  querySemantics?: ViewQuerySemantics): string {
  return hashParts(['typescript-v1', digest, caller.toLowerCase(), canonicalInputs, ...ancestors,
    ...(querySemantics ? [`query-semantics:${querySemantics}`] : [])]);
}
