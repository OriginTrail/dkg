import type { PublishAuthorSelection } from '../src/internal/knowledge-asset-vm-publish-request.js';
const override: PublishAuthorSelection = { agentAddress: 'author' };
const resolved: PublishAuthorSelection = { callerAgentAddress: 'caller', selectedAuthorAgentAddress: 'author' };
// @ts-expect-error An override cannot also carry a caller resolution hint.
const conflictingCaller: PublishAuthorSelection = { agentAddress: 'author', callerAgentAddress: 'caller' };
// @ts-expect-error An override cannot also select a resident candidate.
const conflictingSelection: PublishAuthorSelection = { agentAddress: 'author', selectedAuthorAgentAddress: 'candidate' };
void [override, resolved, conflictingCaller, conflictingSelection];
