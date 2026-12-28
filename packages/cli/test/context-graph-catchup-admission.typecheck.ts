import type { ContextGraphReadAuthorityDecision } from '@origintrail-official/dkg-agent';
import type { ContextGraphCatchupJobInput } from '../src/daemon/context-graph-catchup-job.js';

declare const allowed: Extract<ContextGraphReadAuthorityDecision, { outcome: 'allowed' }>;
declare const denied: Extract<ContextGraphReadAuthorityDecision, { outcome: 'denied' }>;
declare const unavailable: Extract<ContextGraphReadAuthorityDecision, { outcome: 'unavailable' }>;
const accepted: ContextGraphCatchupJobInput['admissionAuthority'] = allowed;
// @ts-expect-error A denied decision cannot mint a catch-up job.
const refused: ContextGraphCatchupJobInput['admissionAuthority'] = denied;
// @ts-expect-error An unanswered read must be retried before minting.
const unanswered: ContextGraphCatchupJobInput['admissionAuthority'] = unavailable;
void [accepted, refused, unanswered];
