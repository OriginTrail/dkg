// SPDX-License-Identifier: Apache-2.0
import { VM_CURRENT_ASSERTION_PRED, WM_CURRENT_ASSERTION_PRED } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { DKGAgent } from './dkg-agent.js';

interface VmProvenanceHost {
  readonly store: Pick<TripleStore, 'insert'>;
  readonly _stampPointer: OmitThisParameter<DKGAgent['_stampPointer']>;
  readonly _stampPointerIfDivergedFromVm: OmitThisParameter<DKGAgent['_stampPointerIfDivergedFromVm']>;
}

/** The update lineage is identical for direct and queued publication. */
export async function stampVmPublishProvenance(host: VmProvenanceHost, input: {
  lifecycleUri: string; metaGraph: string; merkleRoot: string; priorAssertion: string;
}): Promise<void> {
  const bare = input.merkleRoot.replace(/^0x/, '');
  const priorBare = input.priorAssertion.replace(/^0x/, '');
  const priorUri = `${input.lifecycleUri}#assertion-${priorBare}`;
  await host._stampPointer(input.lifecycleUri, VM_CURRENT_ASSERTION_PRED, bare, input.metaGraph);
  await host._stampPointerIfDivergedFromVm(input.lifecycleUri, WM_CURRENT_ASSERTION_PRED, bare, input.metaGraph);
  await host.store.insert([
    { subject: input.lifecycleUri, predicate: 'http://www.w3.org/ns/prov#wasRevisionOf', object: priorUri, graph: input.metaGraph },
    { subject: priorUri, predicate: VM_CURRENT_ASSERTION_PRED, object: `"${priorBare}"`, graph: input.metaGraph },
  ]);
}
