// Loaded only by the negative startup tests. The local graph and direct
// lookup remain intact. Only the live discovery scan differs.
import { MockChainAdapter } from '@origintrail-official/dkg-chain';

const fault = process.env.GATE2_TEST_SCAN;
if (fault === 'head') {
  Object.defineProperty(MockChainAdapter.prototype, 'getBlockNumber', {
    value: async () => { throw new Error('Fixture chain head unavailable'); },
  });
} else {
  const scan = MockChainAdapter.prototype.listenForEvents;
  MockChainAdapter.prototype.listenForEvents = async function* (filter) {
    for await (const event of scan.call(this, filter)) {
      if (event.type !== 'ContextGraphCreated') { yield event; continue; }
      if (fault === 'replaced' || fault === 'duplicate') {
        yield event;
        const data = fault === 'duplicate' ? event.data : { ...event.data, nameHash: '0x' + 'ab'.repeat(32) };
        yield { ...event, data, logIndex: (event.logIndex ?? 0) + 1 };
        continue;
      }
      if (fault === 'tail') {
        yield event;
        throw new Error('Scan failed after dispatch');
      }
      if (fault === 'missing-policy') {
        const data = { ...event.data };
        delete data.accessPolicy;
        yield { ...event, data };
        continue;
      }
      const changes = fault === 'id' ? { contextGraphId: '999' }
        : fault === 'hash' ? { nameHash: '0x' + 'ab'.repeat(32) } : { accessPolicy: 0 };
      yield { ...event, data: { ...event.data, ...changes } };
    }
  };
}
