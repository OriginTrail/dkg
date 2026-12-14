import { QueryAccessDeniedError, type ViewQuerySemantics } from '@origintrail-official/dkg-core';
import { emptyQueryResultForKind } from '@origintrail-official/dkg-query';

/** Denials never consult stored view defaults: missing and unreadable graphs remain indistinguishable. */
export function deniedResult(sparql: string, options: { contextGraphId?: string; accessDenied?: 'empty' | 'error'; semantics?: ViewQuerySemantics }) {
  if (options.accessDenied === 'error') {
    throw new QueryAccessDeniedError();
  }
  const result = emptyQueryResultForKind(sparql);
  return options.contextGraphId ? { ...result, semantics: options.semantics ?? 'per-asset' } : result;
}
