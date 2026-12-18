import { id } from 'ethers';
import type { FinalizedMode } from '../finalized-mode.ts';

export const mode = {
  kind: 'vm',
  accessPolicy: 1,
  assets: [{ assertionRoot: '0x' + '12'.repeat(32), assertionVersion: '1',
    authorAddress: '0x' + '11'.repeat(20), kaId: '1' }],
  contextGraphId: 'scope',
  nameHash: id('scope'),
  onChainContextGraphId: '2',
} as const satisfies FinalizedMode;
