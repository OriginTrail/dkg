// SPDX-License-Identifier: Apache-2.0
/**
 * An approved operation sold per call, run by the real Graph Computer (its
 * compiler, its TypeScript runtime and its journals): described as the gate
 * passes it, run once for a call, the same call again answered as the same
 * execution, and its repeat after the node restarts answered from the
 * execution record without running the program again. A program that fails
 * on a call is answered with the paid fixed answer, and so is its repeat. A
 * call the seller stopped waiting for while the Graph Computer admitted it
 * starts no program.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { CallAnswerGone, OPERATION_FAILED, callServiceIdOf, type GraphOperationDefinition } from '@origintrail-official/dkg-marketplace';
import { cleanupRuntimeFixtures, graph, owner, restartNode, toolFixture } from './_helpers/semantic-runtime-api-fixture.js';
import { graphOperationBackend, invocationIdOf } from '../src/daemon/marketplace-operations.js';

afterEach(cleanupRuntimeFixtures);

// The program may take 30 s: a call has 40 s, keeping the margin for the Graph Computer's steps around the run.
const limits = () => ({ timeoutMs: 40_000, maxRows: 1_000, maxResultBytes: 1024 * 1024, signal: new AbortController().signal });
const INPUTS = ['urn:example:line:A', { atMost: 3 }];

/** An approved operation of `source`, of a public graph, run as the node's own identity: its backend, and what it logs. */
async function sold(source: string) {
  const f = await toolFixture(source, { graphId: graph }, []);
  await f.approve({ allowedCallers: [owner] });
  Object.assign(f.agent, {
    getLocalAgentMode: (address: string) => (address.toLowerCase() === owner.toLowerCase() ? 'custodial' : undefined),
    getContextGraphOnChainPolicy: async () => ({ accessPolicy: 0 }),
    getContextGraphOwner: async () => null,
    getDefaultAgentAddress: () => owner,
  });
  const logs: string[] = [];
  const terms = { contextGraphId: graph, operationIri: f.operation.operationIri, invokeAs: owner, timeoutMs: 40_000 };
  const backend = graphOperationBackend(f.agent, terms, { runtime: () => f.target.runtime, config: () => f.target.config.semanticRuntime }, (m) => logs.push(m));
  return { f, backend, logs };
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
  // The Graph Computer's own admission reads who may read the graph: the seller stops waiting while it does.
  const canRead = f.agent.canReadContextGraph.bind(f.agent);
  vi.spyOn(f.agent, 'canReadContextGraph').mockImplementation(async (...args: Parameters<typeof canRead>) => {
    controller.abort();
    return canRead(...args);
  });
  const call = { requestDigest: `0x${'12'.repeat(32)}`, repeat: false };
  await expect(backend.run(definition, INPUTS, { ...limits(), signal: controller.signal }, call)).rejects.toMatchObject({ code: 'PROGRAM_EXECUTION_CANCELLED' });
  expect(execute).not.toHaveBeenCalled();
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
