import { describe, expect, it } from 'vitest';
import { authoritySeedRelays } from '../src/daemon/authority-seed-relays.js';

const relays = ['/dns4/relay.example/tcp/9090/p2p/12D3KooWDCuLesNUYHGEUY5ksEsfJGbShbZ9ep2Pu7uqCNGvgwnb'];
const hub = '0xC056e67Da4F51377Ad1B01f50F655fFdcCD809F6';
const network = { relays, chain: { chainId: 'gnosis:100', hubAddress: hub } };
const decide = (chain?: { chainId?: string; hubAddress?: string }, relay?: string) => authoritySeedRelays({ relay, network, chain });

describe('the relays an Edge takes its first index of graph access from', () => {
  it('are those of its own network, however chain and Hub are written', () => {
    for (const chain of [
      { chainId: 'gnosis:100', hubAddress: hub },
      { chainId: 'evm:100', hubAddress: hub.toLowerCase() },
      { chainId: '100', hubAddress: hub.toUpperCase().replace('0X', '0x') },
      // What a side doesn't name can't differ.
      { chainId: 'evm:100' }, { hubAddress: hub }, {}, undefined,
    ]) expect(decide(chain), JSON.stringify(chain)).toEqual({ kind: 'use', relays });
    expect(authoritySeedRelays({ relay: undefined, network: { relays }, chain: { chainId: 'evm:31337' } })).toEqual({ kind: 'use', relays });
  });

  it('are none on another chain or with another Hub, and the reason names both', () => {
    expect(decide({ chainId: 'evm:31337', hubAddress: hub })).toEqual({
      kind: 'other-deployment', reason: 'this node is on chain evm:31337, they are on gnosis:100',
    });
    const other = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
    expect(decide({ chainId: 'gnosis:100', hubAddress: other })).toEqual({
      kind: 'other-deployment', reason: `this node uses Hub ${other}, they use ${hub}`,
    });
  });

  it('are none when the node uses no relay, or its network file lists none', () => {
    expect(decide({ chainId: 'gnosis:100', hubAddress: hub }, 'none')).toEqual({ kind: 'none' });
    expect(authoritySeedRelays({ relay: undefined, network: { chain: network.chain }, chain: undefined })).toEqual({ kind: 'none' });
    expect(authoritySeedRelays({ relay: undefined, network: null, chain: undefined })).toEqual({ kind: 'none' });
  });
});
