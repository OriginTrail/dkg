import { resolveContextGraphSubscriptionAdmission, type ContextGraphReadAuthorityInput,
  type ContextGraphReadAuthorityDecision, type ContextGraphSubscriptionAdmission } from '../src/context-graph-read-authority.js';
function contracts(input: ContextGraphReadAuthorityInput, read: ContextGraphReadAuthorityDecision, admission: ContextGraphSubscriptionAdmission) {
  // @ts-expect-error Subscription policy requires explicit provenance.
  void resolveContextGraphSubscriptionAdmission(input);
  void resolveContextGraphSubscriptionAdmission({ ...input, subscriptionProvenance: 'remote' });
  // @ts-expect-error Ordinary reads cannot carry subscription metadata evidence.
  void read.metadataAuthority;
  // @ts-expect-error Ordinary reads cannot claim subscription non-applicability.
  void read.registration;
  if (admission.outcome === 'allowed') { void admission.metadataAuthority; void admission.registration; }
}
void contracts;
