import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { encodeTypeScriptProgramBundle } from '@origintrail-official/dkg-core/typescript-program-bundle';
import { LocalNode, marketGraph, until, here, buyer, sellers, type Chain } from './network.js';

export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
export const price = 10n ** 15n;
export const read = (path: string) => readFileSync(join(here, '..', path), 'utf8');
export function bundle(entry: string, paths: string[], extra: Record<string, string> = {}) {
  return encodeTypeScriptProgramBundle(
    {
      entry,
      files: {
        ...Object.fromEntries(paths.map((p) => [p, read(p)])),
        ...extra,
      },
    },
    sha,
  );
}
async function graphIdOf(node: LocalNode, id: string) {
  const list = await node.api<{ contextGraphs: { id: string; onChainId?: string }[] }>(
    '/api/context-graph/list',
  );
  return list.contextGraphs.find((g) => g.id === id)?.onChainId;
}
export async function ownGraph(node: LocalNode, id: string) {
  if (!(await graphIdOf(node, id))) {
    const created = await node.api<{ registered: boolean }>('/api/context-graph/create', {
      id,
      name: id,
      description: 'Local marketplace search',
      accessPolicy: 0,
      publishPolicy: 1,
      register: true,
    });
    if (!created.registered) throw new Error('Graph registration failed for ' + id);
  }
  return until(id, () => graphIdOf(node, id));
}
export async function connect(c: Chain) {
  const nodes = [...sellers, buyer].map((n) => new LocalNode(n));
  const peers = new Set<string>();
  for (const node of nodes) {
    const { peerId } = await node.node();
    const { identityId, role } = await node.status();
    if (
      peers.has(peerId) ||
      role !== (node.num === buyer ? 'edge' : 'core') ||
      (node.num !== buyer && (!identityId || !(await c.table.nodeExists(identityId))))
    )
      throw new Error('Unexpected membership or duplicate peer on node ' + node.num);
    peers.add(peerId);
  }
  const owner = nodes[2];
  const slot = await ownGraph(owner, marketGraph);
  for (const node of nodes) {
    if (node.num === owner.num) continue;
    if (!(await graphIdOf(node, marketGraph))) {
      await until('graph subscription', async () => {
        try {
          await node.api('/api/context-graph/subscribe', { contextGraphId: marketGraph });
          return true;
        } catch (e) {
          if (e instanceof Error && e.message.includes('HTTP 503')) return;
          throw e;
        }
      });
    }
    const other = await until('graph on node ' + node.num, () => graphIdOf(node, marketGraph));
    if (String(other) !== String(slot)) throw new Error('Marketplace graph slot mismatch');
  }
  console.log('Five peers share marketplace graph', marketGraph, 'in on-chain slot', slot);
}

export async function approve(node: LocalNode, name: string, source: string) {
  const graphId = 'market-services-core-' + node.num;
  await ownGraph(node, graphId);
  const { address, computer } = await node.agent();
  const operationIri = 'urn:local:operation:' + name;
  const programIri = 'urn:local:program:' + name + ':' + sha(source);
  const existing = (await computer.programs.listApprovals({ graphId })).find(
    (a) => a.operationIri === operationIri,
  );
  const upload = () =>
    computer.programs.upload({ graphId, programIri, language: 'typescript-v1', requiredTools: [], source });
  if (!existing) {
    const program = await upload();
    await computer.programs.approve({
      graphId,
      operationIri,
      program,
      allowedCallers: [address],
      typescript: { children: [], timeoutMs: 30000 },
    });
  } else if (
    existing.binding.program.sourceHash === sha(source) &&
    existing.binding.program.programIri === programIri
  ) {
    try {
      await computer.programs.getSource({ graphId, programIri, programLayer: 'wm' });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'PROGRAM_NOT_FOUND')) throw error;
      await upload();
    }
  }
  const receipt = await computer.programs.getApproval({ graphId, operationIri });
  const { binding } = receipt;
  if (
    !binding.enabled ||
    binding.program.sourceHash !== sha(source) ||
    binding.program.programIri !== programIri ||
    binding.executorAgentAddress.toLowerCase() !== address.toLowerCase() ||
    !binding.allowedCallerAgentAddresses.some((x) => x.toLowerCase() === address.toLowerCase())
  )
    throw new Error('Approval differs from expected Program: ' + operationIri);
  console.log(
    `Core ${node.num} approved ${name}  source ${sha(source).slice(0, 12)}  binding ${receipt.bindingDigest.slice(0, 12)}`,
  );
  return {
    kind: 'graph-operation' as const,
    contextGraphId: graphId,
    operationIri,
    invokeAs: address,
    pricePerUnit: String(price),
    timeoutMs: 40000,
  };
}
export type Listing = Awaited<ReturnType<typeof approve>>;
export async function sell(node: LocalNode, calls: Listing[]) {
  await node.setMarket({
    seller: {
      enabled: true,
      tickSeconds: 5,
      calls,
      landing: {
        baseFeeCeilingGwei: 1000,
        lastStretchBaseFeeCeilingGwei: 1000,
        completedMarginSeconds: 0,
      },
    },
  });
  await until('seller ' + node.num, async () => (await node.status()).selling || undefined);
  const { computer } = await node.agent();
  for (const call of calls) {
    const graphId = call.contextGraphId;
    const { binding } = await computer.programs.getApproval({ graphId, operationIri: call.operationIri });
    const stored = await computer.programs.getSource({
      graphId,
      programIri: binding.program.programIri,
      programLayer: 'wm',
    });
    if (stored.sourceHash !== binding.program.sourceHash) throw new Error('Program read-back mismatch');
  }
}
