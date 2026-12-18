// Preload only in the negative CLI canary. Leave fixture creation, lookup
// and all agent APIs intact so the failure has to come from the startup scan.
import { MockChainAdapter } from '@origintrail-official/dkg-chain';

Object.defineProperty(MockChainAdapter.prototype, 'getBlockNumber', {
  value: async () => { throw new Error('Fixture chain head unavailable'); },
});
