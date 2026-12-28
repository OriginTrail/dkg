import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, expect, it, vi } from 'vitest';
import { multiaddr } from '@multiformats/multiaddr';
import { peerIdFromString } from '@libp2p/peer-id';
import { DKGNode } from '../src/node.js';

const caller = new AsyncLocalStorage<string>();
const ASK = '/test/outside-callers/1.0.0';
const nodes: DKGNode[] = [];

async function start(): Promise<DKGNode> {
  const node = new DKGNode({ listenAddresses: ['/ip4/127.0.0.1/tcp/0'], enableMdns: false });
  nodes.push(node);
  await node.start();
  return node;
}

afterEach(async () => {
  for (const node of nodes.splice(0)) await node.stop();
});

it('keeps a connection, its listeners and the requests of its peer apart from the call that dialled it', async () => {
  const [here, peer] = [await start(), await start()];
  const seen: Array<{ on: string; caller: string | undefined }> = [];
  const note = (on: string) => () => { seen.push({ on, caller: caller.getStore() }); };
  for (const event of ['connection:open', 'peer:connect', 'peer:identify', 'connection:close'] as const) {
    here.libp2p.addEventListener(event, note(event));
  }
  await here.libp2p.handle(ASK, stream => {
    note('request')();
    stream.abort(new Error('served'));
  });
  const count = (on: string) => seen.filter(entry => entry.on === on).length;
  const ask = async () => {
    const before = count('request');
    // The dialled side knows the connection a moment later; without it, it would look the peer up.
    await vi.waitFor(() => expect(peer.libp2p.getConnections()).not.toEqual([]), { timeout: 5_000 });
    const stream = await peer.libp2p.dialProtocol(peerIdFromString(here.peerId), ASK);
    await vi.waitFor(() => expect(count('request')).toBeGreaterThan(before), { timeout: 5_000 });
    stream.abort(new Error('served'));
  };

  await caller.run('a short read', async () => {
    const connection = await here.libp2p.dial(multiaddr(peer.multiaddrs[0]!));
    // The caller itself goes on in its own context.
    expect(caller.getStore()).toBe('a short read');
    await ask();
    await vi.waitFor(() => expect(count('peer:identify')).toBeGreaterThan(0), { timeout: 5_000 });
    await connection.close();
    await vi.waitFor(() => expect(count('connection:close')).toBeGreaterThan(0), { timeout: 5_000 });
    // A stream that needs a connection dials one as well.
    (await here.libp2p.dialProtocol(multiaddr(peer.multiaddrs[0]!), '/ipfs/ping/1.0.0')).abort(new Error('dialled'));
  });
  await ask();

  expect(count('connection:open')).toBeGreaterThan(1);
  expect(count('request')).toBeGreaterThan(1);
  expect(seen.filter(entry => entry.caller !== undefined)).toEqual([]);
}, 20_000);

it('still ends a dial when the signal of its caller does', async () => {
  const [here, peer] = [await start(), await start()];
  const ended = AbortSignal.abort(new Error('the caller gave up'));
  await expect(here.libp2p.dial(multiaddr(peer.multiaddrs[0]!), { signal: ended })).rejects.toThrow();
  expect(here.libp2p.getConnections()).toEqual([]);
});
