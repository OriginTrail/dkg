import { projectRegisteredPublicMetadataAuthority, type RegisteredPublicMetadataAuthority } from '../src/registered-public-metadata-authority.js';
import type { RegisteredContextGraphAuthority } from '../src/registered-context-graph-authority.js';
import type { ContextGraphSubscriptionAdmission } from '../src/context-graph-read-authority.js';

export function projectPublicOnly(authority: RegisteredContextGraphAuthority) {
  if (authority.kind === 'public') return projectRegisteredPublicMetadataAuthority('cg', authority);
  // @ts-expect-error private, unavailable and unregistered reads convey no public evidence
  return projectRegisteredPublicMetadataAuthority('cg', authority);
}
// @ts-expect-error the registered-public token cannot be forged structurally
export const forged: RegisteredPublicMetadataAuthority = { contextGraphId: 'cg', onChainId: '7' };
const proof = projectRegisteredPublicMetadataAuthority('cg', { kind: 'public', onChainId: 7n });
// @ts-expect-error a refused decision cannot carry public-metadata authority
export const denied: ContextGraphSubscriptionAdmission = { outcome: 'denied', grantScope: 'none', source: 'registered-chain', reason: 'private', metadataBootstrap: 'forbidden', metadataAuthority: proof };
// @ts-expect-error an unavailable decision cannot carry public-metadata authority
export const unavailable: ContextGraphSubscriptionAdmission = { outcome: 'unavailable', dependency: 'chain', source: 'registered-chain', reason: 'offline', metadataBootstrap: 'eligible', metadataAuthority: proof };

export const allowed: ContextGraphSubscriptionAdmission = { outcome: 'allowed', grantScope: 'public',
  source: 'registered-chain', reason: 'registered public graph', metadataBootstrap: 'eligible', metadataAuthority: proof };
