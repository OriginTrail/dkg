// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '../src/dkg-agent.js';
import type { CoreHostingRequest } from '../src/core-hosted-public-cg-record-decision.js';

declare const agent: DKGAgent;
declare const evidence: CoreHostingRequest;
type PublicResult = Awaited<ReturnType<DKGAgent['recordCoreHostedPublicCg']>>;
type AssertFalse<T extends false> = T;
export type ActivationIsInternal = AssertFalse<'activating' extends PublicResult ? true : false>;
void agent.recordCoreHostedPublicCg('7', 'my-graph', { durable: true, namespaceVerified: true });
// @ts-expect-error Resolved ACK evidence is internal to the agent.
void agent.recordCoreHostedPublicCg(evidence);
// @ts-expect-error Only the namespace resolver may supply a resolved request.
void agent.recordResolvedCoreHosting(evidence);
