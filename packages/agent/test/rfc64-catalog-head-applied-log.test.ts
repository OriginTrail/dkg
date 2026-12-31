/**
 * What the author catalog brings is stored by the receiver; the node says so
 * with one line per applied head. The catalog service is replaced by one that
 * keeps the options the agent builds it with, so its receiver hooks are the
 * agent's own.
 */
import { describe, expect, it, vi } from 'vitest';

const built = vi.hoisted(() => ({ options: [] as any[] }));
vi.mock('../src/rfc64/public-catalog-service-v1.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/rfc64/public-catalog-service-v1.js')>(),
  Rfc64PublicCatalogServiceV1: class {
    constructor(options: unknown) { built.options.push(options); }
  },
}));

const { DKGAgent } = await import('../src/dkg-agent.js');

const CG = '0x1111111111111111111111111111111111111111/applied-head-log';
const AUTHOR = '0x2222222222222222222222222222222222222222';
const PROVIDER = '12D3KooWProviderOfTheCatalogHeadAbcd1234';

function receiverHooks(localAuthors: string[]) {
  const lines: string[] = [];
  const agent = Object.create(DKGAgent.prototype);
  Object.defineProperties(agent, Object.fromEntries(Object.entries({
    config: { rfc64CatalogExecutionPlan: { killSwitchActive: false, standaloneTrack2Enabled: true } },
    rfc64PersistenceV1: { controlObjects: {}, inventory: {} },
    peerId: '12D3KooWSelf',
    router: {},
    log: { info: (_ctx: unknown, line: string) => { lines.push(line); }, warn: () => {}, debug: () => {} },
    createRfc64PublicCatalogNativeOptionsV1: () => ({}),
    rfc64CatalogAccessAuthorityV1: () => ({}),
    rfc64CatalogHeadDeliveryPortsV1: () => ({}),
    listLocalAgents: () => localAuthors.map((agentAddress) => ({ agentAddress })),
    forwardRemoteRfc64CatalogHeadV1: () => {},
    requestRfc64SwmCatalogProjectionV1: () => {},
  }).map(([name, value]) => [name, { value, writable: true }])));
  agent.createRfc64PublicCatalogServiceV1({ operationId: 'test', operationName: 'system' });
  return { receiver: built.options.at(-1).receiver, lines };
}

describe('an applied author catalog head', () => {
  it.each([
    ['of another author', [] as string[]],
    ['of an agent on this node', [AUTHOR]],
  ])('is logged once, with graph, version and provider: %s', (_name, localAuthors) => {
    const { receiver, lines } = receiverHooks(localAuthors);

    receiver.onHeadApplied({ contextGraphId: CG, authorAddress: AUTHOR, catalogVersion: '7' }, PROVIDER);

    expect(lines).toEqual([`RFC-64 catalog head applied cg=${CG} version=7 from=Abcd1234`]);
  });
});
