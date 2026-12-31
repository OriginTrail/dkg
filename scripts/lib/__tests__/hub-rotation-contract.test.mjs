// The contract swap of the Hub rotation probe, against a Hub and a chain made up here.
import assert from 'node:assert/strict';
import test from 'node:test';
import { restore, rotate } from '../qa/hub-rotation-contract.mjs';

const NAME = 'KnowledgeAssetsLifecycle';
const mined = { wait: async () => ({ contractAddress: '0xCopy' }) };

function chain({ copyCode = '0xcode' } = {}) {
  const contracts = new Map([['Token', '0xToken'], [NAME, '0xOriginal']]);
  const calls = [];
  const list = entries => entries.map(([name, addr]) => ({ name, addr }));
  return {
    contracts, calls, block: 7,
    hub: {
      getAllContracts: async () => list([...contracts]),
      getAllAssetStorages: async () => list([['DKGKnowledgeAssets', '0xStorage']]),
      getContractAddress: async name => contracts.get(name),
      setAndReinitializeContracts: async (set, storages, initialize) => {
        calls.push([set[0].addr, initialize]);
        for (const { name, addr } of set) contracts.set(name, addr);
        return mined;
      },
    },
    provider: {
      getBlock: async block => ({ transactions: block === 7 ? ['0xother', '0xcreation'] : [] }),
      getTransactionReceipt: async hash => ({ contractAddress: hash === '0xcreation' ? '0xoriginal' : null }),
      getTransaction: async hash => ({ hash, data: '0xinit', gasLimit: 5n }),
      getCode: async address => (address === '0xCopy' ? copyCode : '0xcode'),
    },
    signer: { sendTransaction: async request => { calls.push(request); return mined; } },
  };
}

test('the copy comes from the original creation, is registered and initialized, and the old address comes back', async () => {
  const fixture = chain();
  let state;
  const copy = await rotate({ ...fixture, save: async saved => {
    assert.equal(fixture.contracts.get(NAME), '0xOriginal', 'the state is kept before the Hub changes');
    state = JSON.parse(JSON.stringify(saved));
  } });
  assert.equal(copy, '0xCopy');
  assert.equal(fixture.contracts.get(NAME), '0xCopy');
  assert.deepEqual(fixture.calls, [{ data: '0xinit', gasLimit: 5n }, ['0xCopy', ['0xCopy']]]);

  assert.equal(await restore({ hub: fixture.hub, state }), '0xOriginal');
  assert.equal(fixture.contracts.get(NAME), '0xOriginal');
  await restore({ hub: fixture.hub, state });
  assert.equal(fixture.calls.length, 3, 'a second restore sends nothing');
  fixture.contracts.set('Token', '0xAnother');
  await assert.rejects(restore({ hub: fixture.hub, state }), /not as it was: Token: 0xToken -> 0xAnother$/);
});

test('nothing is registered when the copy differs or the creation cannot be found', async () => {
  for (const [fixture, message] of [[chain({ copyCode: '0xelse' }), /differs/], [{ ...chain(), block: 8 }, /another chain/]]) {
    await assert.rejects(rotate({ ...fixture, save: async () => assert.fail('no state without a change') }), message);
    assert.equal(fixture.contracts.get(NAME), '0xOriginal');
  }
});
