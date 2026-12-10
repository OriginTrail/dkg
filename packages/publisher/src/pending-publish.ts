import { ethers } from 'ethers';
import { GRAPH_KA_CONTENT_SCOPE_VERSION } from '@origintrail-official/dkg-core';
import type { JournalEntry } from './publish-journal.js';
import type { Quad } from '@origintrail-official/dkg-storage';

export interface PendingPublish {
  ual: string;
  contextGraphId: string;
  dataQuads: Quad[];
  metadataQuads: Quad[];
  timeout: ReturnType<typeof setTimeout>;
  expectedPublisherAddress: string;
  expectedMerkleRoot: Uint8Array;
  expectedStartKAId: bigint;
  expectedEndKAId: bigint;
  expectedChainId: string;
  rootEntities: string[];
  createdAt: number;
  restoredFromJournal: boolean;
  confirmationBlockLowerBound?: number;
  graphScoped?: {
    assertionVersion: string;
    vmGraph: string;
    swmGraph: string;
    subGraphName?: string;
  };
}


export function pendingPublishJournalEntry(p: PendingPublish): JournalEntry {
  return {
        ual: p.ual,
        contextGraphId: p.contextGraphId,
        expectedPublisherAddress: p.expectedPublisherAddress,
        expectedMerkleRoot: ethers.hexlify(p.expectedMerkleRoot),
        expectedStartKAId: p.expectedStartKAId.toString(),
        expectedEndKAId: p.expectedEndKAId.toString(),
        expectedChainId: p.expectedChainId,
        rootEntities: p.rootEntities,
        ...(p.graphScoped
          ? {
              contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
              assertionVersion: p.graphScoped.assertionVersion,
              subGraphName: p.graphScoped.subGraphName,
            }
          : {}),
        createdAt: p.createdAt,
        confirmationBlockLowerBound: p.confirmationBlockLowerBound,
      };
}
