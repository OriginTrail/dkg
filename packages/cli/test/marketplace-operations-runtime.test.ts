// SPDX-License-Identifier: Apache-2.0
/**
 * An approved operation sold per call, run by the real Graph Computer (its
 * compiler, its TypeScript runtime and its journals): described as the gate
 * passes it, run once for a call, the same call again answered as the same
 * execution, and its repeat after the node restarts answered from the
 * execution record without running the program again. A program that fails
 * on a call is answered with the paid fixed answer, and so is its repeat. A
 * call the seller stopped waiting for while the Graph Computer admitted it
 * starts no program. A sold call's saved queries, its children's included,
 * run per asset, and its execution is kept to that: the same invocation
 * under other query semantics is refused.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { CallAnswerGone, OPERATION_FAILED, callServiceIdOf, type GraphOperationDefinition } from '@origintrail-official/dkg-marketplace';
import {
  bindingInput, cleanupRuntimeFixtures, graph, owner, readQuery, restartNode, sourceGraph, toolApi, toolFixture,
} from './_helpers/semantic-runtime-api-fixture.js';
import { graphOperationBackend, invocationIdOf } from '../src/daemon/marketplace-operations.js';
import { invokeBoundSemanticProgram } from '../src/semantic-runtime-invocation.js';

afterEach(cleanupRuntimeFixtures);

// The program may take 30 s: a call has 40 s, keeping the margin for the Graph Computer's steps around the run.
const limits = () => ({ timeoutMs: 40_000, maxRows: 1_000, maxResultBytes: 1024 * 1024, signal: new AbortController().signal });
const INPUTS = ['urn:example:line:A', { atMost: 3 }];
type Fixture = Awaited<ReturnType<typeof toolFixture>>;

/** The backend of the node's operation `operationIri`, of a public graph, sold as the node's own identity, and what it logs. */
function sellerOf(f: Fixture, operationIri: string) {
  Object.assign(f.agent, {
    getLocalAgentMode: (address: string) => (address.toLowerCase() === owner.toLowerCase() ? 'custodial' : undefined),
    getContextGraphOnChainPolicy: async () => ({ accessPolicy: 0 }),
    getContextGraphOnChainAccess: async () => ({ accessPolicy: 0 }),
    getContextGraphOwner: async () => null,
    getDefaultAgentAddress: () => owner,
  });
  const logs: string[] = [];
  const terms = { contextGraphId: graph, operationIri, invokeAs: owner, timeoutMs: 40_000 };
  const backend = graphOperationBackend(f.agent, terms, { runtime: () => f.target.runtime, config: () => f.target.config.semanticRuntime }, (m) => logs.push(m));
  return { backend, logs };
}

/** An approved operation of `source`, of a public graph, run as the node's own identity: its backend, and what it logs. */
async function sold(source: string) {
  const f = await toolFixture(source, { graphId: graph }, []);
  await f.approve({ allowedCallers: [owner] });
  return { f, ...sellerOf(f, f.operation.operationIri) };
}

it('runs an approved operation once per call, and answers a repeat after a restart from its record', async () => {
  const { f, backend, logs } = await sold('export function run(line, options) { return { line, atMost: options.atMost }; }');
  const compile = vi.spyOn(f.target.runtime!.typescript!, 'compile');
  const definition = await backend.describe() as GraphOperationDefinition;
  expect(logs).toEqual([]);
  // Compiled when read, as the Graph Computer checks it before a run: no call waits for the compiler.
  expect(compile).toHaveBeenCalled();
  expect(definition).toMatchObject({
    kind: 'graph-operation', contextGraphId: graph, operationIri: f.operation.operationIri, programIri: f.program.programIri,
    grants: { tools: [], maxCalls: 64, maxConcurrency: 4, timeoutMs: 30_000, children: [] },
  });
  expect(callServiceIdOf(definition)).toMatch(/^0x[0-9a-f]{64}$/);

  const call = { requestDigest: `0x${'ab'.repeat(32)}`, repeat: false };
  const execute = vi.spyOn(f.target.runtime!.typescript!, 'execute');
  const outputs = await backend.run(definition, INPUTS, limits(), call) as string[];
  expect(outputs.map((o) => JSON.parse(o))).toEqual([{ line: 'urn:example:line:A', atMost: 3 }]);
  expect(f.target.runtime!.store.execution(`urn:sr:execution:${invocationIdOf(call.requestDigest)}`)?.status).toBe('completed');
  // The same call again is the same execution: answered from its record.
  expect(await backend.run(definition, INPUTS, limits(), call)).toEqual(outputs);
  expect(execute).toHaveBeenCalledTimes(1);

  await restartNode(f.target);
  const executeAfter = vi.spyOn(f.target.runtime!.typescript!, 'execute');
  expect(await backend.run(definition, INPUTS, limits(), { ...call, repeat: true })).toEqual(outputs);
  await expect(backend.run(definition, INPUTS, limits(), { requestDigest: `0x${'cd'.repeat(32)}`, repeat: true })).rejects.toBeInstanceOf(CallAnswerGone);
  expect(executeAfter).not.toHaveBeenCalled();
});

it('starts no program once the seller stopped waiting, however long the Graph Computer took to admit the call', async () => {
  const { f, backend } = await sold('export function run(line) { return line; }');
  const definition = await backend.describe() as GraphOperationDefinition;
  const execute = vi.spyOn(f.target.runtime!.typescript!, 'execute');
  const controller = new AbortController();
  // The Graph Computer's own admission reads who may read the graph: the seller stops waiting while it does. The node's
  // read is a mock: the read itself is its implementation, which the new one calls.
  const canRead = f.agent.canReadContextGraph.getMockImplementation()!;
  f.agent.canReadContextGraph.mockImplementation(async (...args: Parameters<typeof canRead>) => {
    controller.abort();
    return canRead(...args);
  });
  const call = { requestDigest: `0x${'12'.repeat(32)}`, repeat: false };
  await expect(backend.run(definition, INPUTS, { ...limits(), signal: controller.signal }, call)).rejects.toMatchObject({ code: 'PROGRAM_EXECUTION_CANCELLED' });
  expect(execute).not.toHaveBeenCalled();
});

it('starts no program once the Graph Computer\'s admission left too little of the call\'s time, its seller still waiting', async () => {
  const { f, backend } = await sold('export function run(line) { return line; }');
  const definition = await backend.describe() as GraphOperationDefinition;
  const execute = vi.spyOn(f.target.runtime!.typescript!, 'execute');
  const now = Date.now.bind(Date);
  let ahead = 0;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
  // Its admission reads who may read the graph: 15 s go by meanwhile, which leaves 25 s of the call's 40 for a 30 s program.
  const canRead = f.agent.canReadContextGraph.getMockImplementation()!;
  f.agent.canReadContextGraph.mockImplementation(async (...args: Parameters<typeof canRead>) => {
    ahead = 15_000;
    return canRead(...args);
  });
  try {
    const call = { requestDigest: `0x${'78'.repeat(32)}`, repeat: false };
    await expect(backend.run(definition, INPUTS, limits(), call)).rejects.toMatchObject({ code: 'PROGRAM_EXECUTION_CANCELLED' });
    expect(execute).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it('keeps a sold call\'s execution to the query semantics it pinned: the same invocation under others is refused, after a restart too', async () => {
  const { f, backend } = await sold('export function run(line) { return line; }');
  const definition = await backend.describe() as GraphOperationDefinition;
  const call = { requestDigest: `0x${'34'.repeat(32)}`, repeat: false };
  const outputs = await backend.run(definition, INPUTS, limits(), call);
  const again = (querySemantics?: 'merged' | 'per-asset') => invokeBoundSemanticProgram(f.agent, f.target.runtime!, graph, f.operation.operationIri,
    invocationIdOf(call.requestDigest), f.target.config.semanticRuntime!, owner, { inputs: INPUTS, ...(querySemantics ? { querySemantics } : {}) });
  await expect(again('merged')).rejects.toMatchObject({ code: 'INVOCATION_LAYER_CONFLICT' });
  await expect(again()).rejects.toMatchObject({ code: 'INVOCATION_LAYER_CONFLICT' });
  await restartNode(f.target);
  await expect(again('merged')).rejects.toMatchObject({ code: 'INVOCATION_LAYER_CONFLICT' });
  // Under the semantics it pinned, it is the same execution: answered from its record.
  expect((await again('per-asset')).outputs).toEqual(outputs);
});

it('runs the saved queries of a sold operation\'s child per asset too, and those of one not sold as the node is set', async () => {
  // The child reads a saved query of the graph's catalog; the operation sold calls the child.
  const queryTool = 'urn:example:tool:catalog';
  const f = await toolFixture(`import { invoke_tool } from '${toolApi}';
    export function run() { return invoke_tool('${queryTool}', { selector: 'device-value' }); }`,
  { graphId: graph, query: { selector: 'device-value', outputSchema: bindingInput().sparqlRead.outputSchema } }, [queryTool]);
  const query = f.agent.query.getMockImplementation()!;
  const semantics: Array<string | undefined> = [];
  f.agent.query.mockImplementation(async (sparql: string, opts: any) => {
    // Its catalog, read by the Graph Computer and by the seller alike: one saved query, on Verifiable Memory.
    if (typeof opts?.source === 'string' && opts.source.endsWith('catalog')) {
      return { bindings: opts.view === 'verifiable-memory' ? [{ q: 'urn:dkg:profile:tenant-data:query:device-value', name: 'device-value',
        scopeGraph: `did:dkg:context-graph:${graph}/equipment`, catalog: 'urn:dkg:profile:tenant-data:catalog:devices', catalogName: 'Devices',
        sparql: readQuery, executionView: 'verifiable-memory' }] : [] };
    }
    if (opts?.source === 'semantic-runtime-dkg-query') semantics.push(opts.semantics);
    return query(sparql, opts);
  });
  await f.approve({ allowedCallers: [owner] });
  const parent = await f.manager.programs.upload({ graphId: sourceGraph, language: 'typescript-v1', requiredTools: [],
    permittedPrograms: [f.program.programIri], source: `import { invoke_program } from '${toolApi}';
      export function run() { return invoke_program('${f.program.programIri}', []); }` });
  const operation = { graphId: graph, operationIri: 'urn:test:sold-parent' };
  await f.manager.programs.approve({ ...operation, program: parent, allowedCallers: [owner], typescript: { children: [f.operation] } });
  const { backend, logs } = sellerOf(f, operation.operationIri);
  const definition = await backend.describe() as GraphOperationDefinition;
  expect([definition?.kind, logs]).toEqual(['graph-operation', []]);
  await backend.run(definition, [], limits(), { requestDigest: `0x${'56'.repeat(32)}`, repeat: false });
  expect(semantics).toEqual(['per-asset']);
  // Not sold, the same operation reads as the node is set.
  semantics.length = 0;
  await f.manager.programs.invoke(operation);
  expect(semantics).toEqual([undefined]);
});

it('answers a call its program fails on with the paid fixed answer, and its repeat after a restart with the same', async () => {
  const { f, backend } = await sold('export function run(line) { throw new Error(`no such line: ${line}`); }');
  const definition = await backend.describe() as GraphOperationDefinition;
  const call = { requestDigest: `0x${'ef'.repeat(32)}`, repeat: false };
  expect(await backend.run(definition, INPUTS, limits(), call)).toBe(OPERATION_FAILED);
  expect(f.target.runtime!.store.execution(`urn:sr:execution:${invocationIdOf(call.requestDigest)}`)?.status).toBe('failed');
  await restartNode(f.target);
  expect(await backend.run(definition, INPUTS, limits(), { ...call, repeat: true })).toBe(OPERATION_FAILED);
});
