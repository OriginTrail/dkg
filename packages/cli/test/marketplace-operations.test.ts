// SPDX-License-Identifier: Apache-2.0
/**
 * The daemon's operations sold per call: the gate on an approval and its
 * children's, what an operation's service id names of its approval (what runs,
 * not who runs it or may call it), and its backend against a stubbed Graph
 * Computer: what it describes, a call run as the node's identity under an
 * invocation id from the request digest, and a repeat answered from the
 * execution record, running nothing. A program's own failure is the paid fixed
 * answer, and its repeat gets it again; any other failure is passed on.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildQueryCatalogWrite, encodeQueryCatalogBindings } from '@origintrail-official/dkg-core';
import { decodeQueryCatalogBindings, type QueryCatalogItem } from '@origintrail-official/dkg-core/query-catalog';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { TypeScriptCompilationFailure, type SemanticProgramBinding, type SemanticQueryOutputSchema, type SemanticTypeScriptGrant } from '@origintrail-official/dkg-semantic-runtime';
import {
  CALL_LIMITS,
  CallAnswerGone,
  CallRefused,
  OPERATION_FAILED,
  callServiceIdOf,
  grantsDigestOf,
  isCanonicalDefinition,
  type CallDefinition,
  type GraphOperationDefinition,
} from '@origintrail-official/dkg-marketplace';
import { SemanticProgramError, type ConfiguredSemanticRuntimeService } from '../src/semantic-runtime.js';
import { programBindingDigest } from '../src/semantic-runtime-program-bindings.js';
import { createSemanticQueryPin } from '../src/semantic-runtime-query-pins.js';
import { hashParts } from '../src/semantic-runtime-values.js';
import { gateOperation, graphOperationBackend, invocationIdOf, serviceIdOf, type OperationTerms } from '../src/daemon/marketplace-operations.js';

const invoke = vi.hoisted(() => vi.fn());
const loadProgram = vi.hoisted(() => vi.fn());
vi.mock('../src/semantic-runtime.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/semantic-runtime.js')>()),
  invokeBoundSemanticProgram: invoke,
}));
// Where the Graph Computer's own checks before a run read a program from. Its original imports the module that
// checks, which imports it back: replaced whole, it is never loaded.
vi.mock('../src/semantic-runtime-program-source.js', () => ({
  loadStoredSemanticProgram: loadProgram,
  assertSemanticContextGraphMember: vi.fn(),
  forkStoredSemanticProgram: vi.fn(),
}));
/** The stubbed Graph Computer's execution records: each execution's status, and its journal's receipt. */
const records = vi.hoisted(() => ({
  executions: new Map<string, { status: string; partitionId: string }>(),
  receipts: new Map<string, { contextGraphId: string; outputs: string[] }>(),
}));
vi.mock('@origintrail-official/dkg-semantic-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@origintrail-official/dkg-semantic-runtime')>()),
  ExecutionReceiptJournal: class {
    readonly terminal: { contextGraphId: string; outputs: string[] } | undefined;
    constructor(_store: unknown, executionIri: string) {
      this.terminal = records.receipts.get(executionIri);
    }
  },
}));

const CG = 'cg-sold';
const SELF = '0x000000000000000000000000000000000000abcd';
const OTHER_SELF = '0x000000000000000000000000000000000000abce';
const SOVEREIGN = '0x000000000000000000000000000000000000abcf';
const STRANGER = '0x0000000000000000000000000000000000000bad';
const OP = 'urn:example:operation:hottest';
const PROGRAM = 'urn:example:program:hottest:1';
const SOURCE = 'export function run(line) { return line; }';
const TERMS: OperationTerms = { contextGraphId: CG, operationIri: OP, invokeAs: SELF, timeoutMs: 30_000 };
const DIGEST = `0x${'ab'.repeat(32)}`;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const SCHEMA: SemanticQueryOutputSchema = {
  type: 'object', additionalProperties: false, required: ['bindings'], properties: {
    bindings: { type: 'array', maxItems: 10, items: { type: 'object', additionalProperties: false, required: ['d'], properties: { d: { type: 'string', maxLength: 256 } } } },
  },
};

/** A saved query as the catalog writes it, and as it decodes it again. */
function itemOf(over: { name?: string; view?: 'verifiable-memory' | 'working-memory' } = {}): QueryCatalogItem {
  const { savedQuery } = buildQueryCatalogWrite({
    contextGraphId: CG, name: over.name ?? 'Devices', sparql: 'SELECT ?d WHERE { ?d <urn:example:line> {{line}} }', subGraph: '__context_graph',
    catalogSlug: 'devices', catalogName: 'Devices', rank: 1, catalogRank: 0, parameters: [{ name: 'line', type: 'iri' }],
    view: (over.view ?? 'verifiable-memory') as 'verifiable-memory',
  });
  return decodeQueryCatalogBindings(encodeQueryCatalogBindings([savedQuery]), { contextGraphId: CG })[0]!;
}
const ITEM = itemOf();
const pinOf = (item: QueryCatalogItem) => createSemanticQueryPin(item.queryIri, item, SCHEMA);

/** An approval of `OP`: a TypeScript program run by the node's identity, which it lets call it, reading one saved query. */
function approval(over: Partial<SemanticProgramBinding> = {}, typescript: Partial<SemanticTypeScriptGrant> = {}): SemanticProgramBinding {
  const binding: SemanticProgramBinding = {
    operationIri: OP, contextGraphId: CG, enabled: true, allowedCallerAgentAddresses: [SELF], executorAgentAddress: SELF,
    program: { contextGraphId: CG, programIri: PROGRAM, programLayer: 'vm', authorAgentAddress: SELF, sourceHash: sha(SOURCE) },
    query: pinOf(ITEM),
    typescript: { children: [], requiredTools: ['urn:dkg:tool:query'], maxCalls: 16, maxConcurrency: 2, timeoutMs: 20_000, ...typescript },
    ...over,
  };
  // An approval as the node keeps it holds no field that is not set.
  for (const key of Object.keys(binding) as Array<keyof SemanticProgramBinding>) if (binding[key] === undefined) delete binding[key];
  return binding;
}

/** The `n`th child operation: it reads nothing, and calls the ones given. */
function childOf(n: number, children: SemanticProgramBinding[] = [], over: Partial<SemanticProgramBinding> = {}): SemanticProgramBinding {
  return approval({
    operationIri: `urn:example:operation:child-${n}`, query: undefined,
    program: { contextGraphId: CG, programIri: `urn:example:program:child-${n}`, programLayer: 'vm', authorAgentAddress: SELF, sourceHash: sha(`child ${n}`) },
    ...over,
  }, { requiredTools: [], children: children.map(pinned) });
}
const pinned = (child: SemanticProgramBinding) =>
  ({ contextGraphId: child.contextGraphId, operationIri: child.operationIri, programIri: child.program.programIri, bindingDigest: programBindingDigest(child) });
const calling = (parent: SemanticProgramBinding, children: SemanticProgramBinding[]): SemanticProgramBinding =>
  ({ ...parent, typescript: { ...parent.typescript!, children: children.map(pinned) } });
/** `OP` calling one child, pinned as approved, whose own limit leaves a call less than its margin. */
function slowTree(): SemanticProgramBinding[] {
  const child = childOf(1);
  const slow = { ...child, typescript: { ...child.typescript!, timeoutMs: 25_000 } };
  return [calling(approval(), [slow]), slow];
}

const IDENTITIES = { getLocalAgentMode: (address: string) => ({ [SELF]: 'custodial', [OTHER_SELF]: 'custodial', [SOVEREIGN]: 'self-sovereign' })[address.toLowerCase()] };
const gate = (approvals: SemanticProgramBinding[], terms: Partial<OperationTerms> = {}) => gateOperation(IDENTITIES, approvals, { ...TERMS, ...terms });
function idOf(approvals: SemanticProgramBinding[]): string {
  const gated = gate(approvals);
  if ('refused' in gated) throw new Error(gated.refused);
  return serviceIdOf(gated, TERMS);
}

describe('the gate', () => {
  it('passes a TypeScript program the node runs and may call, reading through a saved query, and says what it runs', () => {
    const root = approval();
    const pin = root.query!;
    const grants = {
      query: { selector: pin.selector, queryIri: pin.queryIri, definitionSha256: pin.definitionSha256, outputSchemaSha256: pin.outputSchemaSha256 },
      tools: ['urn:dkg:tool:query'], maxCalls: 16, maxConcurrency: 2, timeoutMs: 20_000, children: [],
    };
    expect(gate([root])).toEqual({ grants, grantsDigest: grantsDigestOf(grants), approvals: [root] });
    expect('refused' in gate([approval({ executionLayer: 'wm' })])).toBe(false);
    // Its own limit leaves a call the margin for the Graph Computer's steps around the run: an approval's default
    // limit, 30 s, fits the default time of an operation's call.
    expect('refused' in gate([approval({}, { timeoutMs: 20_000 })], { timeoutMs: 30_000 })).toBe(false);
    expect('refused' in gate([approval({}, { timeoutMs: 30_000 })], { timeoutMs: CALL_LIMITS.operationTimeoutMs })).toBe(false);
  });

  it.each([
    ['invokeAs is not an identity of the node', [approval()], { invokeAs: STRANGER }, /is not an identity of this node/],
    ['invokeAs is not one it holds the key of', [approval()], { invokeAs: SOVEREIGN }, /is not an identity of this node/],
    ['it is not approved', [], {}, /is not approved/],
    ['its approval is not in force', [approval({ enabled: false })], {}, /is not approved/],
    ['its executor is not the node\'s', [approval({ executorAgentAddress: STRANGER })], {}, /runs as an identity that is not this node's/],
    ['it does not let invokeAs call it', [approval({ allowedCallerAgentAddresses: [OTHER_SELF] })], {}, /does not let 0x0+abcd call it/],
    ['it may read with SPARQL of its own', [approval({ sparqlRead: { toolIri: 'urn:example:tool:sparql' } as never })], {}, /SPARQL of its own/],
    ['it may create assets', [approval({ assetCreation: { toolIri: 'urn:example:tool:create' } })], {}, /create assets/],
    ['it may call n8n', [approval({ n8n: { toolIri: 'urn:dkg:tool:n8n' } as never })], {}, /n8n/],
    ['it may call the local model', [approval({ localLlm: { toolIri: 'urn:dkg:tool:safe-llm', configurationSha256: 'aa'.repeat(32) } })], {}, /local model/],
    ['its records are shared', [approval({ executionLayer: 'swm' })], {}, /outside Working Memory/],
    ['its records are published', [approval({ executionLayer: 'vm' })], {}, /outside Working Memory/],
    ['it is not a TypeScript program', [approval({ typescript: undefined })], {}, /not a TypeScript program/],
    ['it leaves a call less than its margin', [approval({}, { timeoutMs: 20_001 })], {},
      /may take 20001 ms, which leaves less than 10000 ms of the 30000 ms a call has: its call service's timeoutMs must be at least 30001$/],
    ['it leaves no call its margin', [approval({}, { timeoutMs: 90_001 })], { timeoutMs: 100_000 }, /of the 100000 ms a call has: a call may take at most 100000 ms$/],
    ['a child leaves a call less than its margin', slowTree(), {}, /child-1 may take 25000 ms, which leaves less than 10000 ms of the 30000 ms a call has/],
  ])('refuses one when %s', (_why, approvals, terms, message) => {
    const gated = gate(approvals as SemanticProgramBinding[], terms);
    expect('refused' in gated && gated.refused).toMatch(message);
  });

  it('passes children that pass it in turn, each by what it runs, sorted', () => {
    const grandchild = childOf(3);
    const [first, second] = [childOf(1), childOf(2, [grandchild])];
    const root = calling(approval(), [second, first]);
    const gated = gate([root, first, second, grandchild]);
    if ('refused' in gated) throw new Error(gated.refused);
    const childGate = (child: SemanticProgramBinding, rest: SemanticProgramBinding[]) => {
      const g = gateOperation(IDENTITIES, [child, ...rest], { ...TERMS, operationIri: child.operationIri });
      if ('refused' in g) throw new Error(g.refused);
      return g.grantsDigest;
    };
    expect(gated.grants.children).toEqual([
      { operationIri: first.operationIri, programIri: first.program.programIri, sourceHash: first.program.sourceHash, grantsDigest: childGate(first, []) },
      { operationIri: second.operationIri, programIri: second.program.programIri, sourceHash: second.program.sourceHash, grantsDigest: childGate(second, [grandchild]) },
    ]);
    expect(gated.approvals.map((a) => a.operationIri)).toEqual([OP, second.operationIri, grandchild.operationIri, first.operationIri]);
  });

  it('refuses one whose children are not approved as pinned, or do not pass it', () => {
    const child = childOf(1);
    const refusedWith = (approvals: SemanticProgramBinding[]) => {
      const gated = gate(approvals);
      return 'refused' in gated ? gated.refused : 'passed';
    };
    const root = calling(approval(), [child]);
    expect(refusedWith([root])).toMatch(/calls urn:example:operation:child-1, which is not approved as it pins/);
    expect(refusedWith([root, { ...child, authorizationRevision: 2 }])).toMatch(/not approved as it pins/);
    const moved = { ...root, typescript: { ...root.typescript!, children: [{ ...pinned(child), programIri: 'urn:example:program:elsewhere' }] } };
    expect(refusedWith([moved, child])).toMatch(/not approved as it pins/);
    const reading = childOf(1, [], { sparqlRead: { toolIri: 'urn:example:tool:sparql' } as never });
    expect(refusedWith([calling(approval(), [reading]), reading])).toMatch(/child-1 may read with SPARQL of its own/);
    const notCalling = childOf(1, [], { allowedCallerAgentAddresses: [OTHER_SELF] });
    expect(refusedWith([calling(approval(), [notCalling]), notCalling])).toMatch(/child-1 does not let/);
  });

  it('refuses children that nest over eight deep, as the Graph Computer runs them', () => {
    // c1 calls c2, ..., c8 calls c9.
    let chain: SemanticProgramBinding[] = [childOf(9)];
    for (let n = 8; n >= 1; n--) chain = [childOf(n, [chain[0]!]), ...chain];
    expect(gate([calling(approval(), [chain[0]!]), ...chain])).toMatchObject({ refused: 'its child operations nest over 8 deep' });
    expect('refused' in gate([calling(approval(), [chain[2]!]), ...chain.slice(2)])).toBe(false);
  });

  it('gates each operation once, however many of the operations above it call it', () => {
    // Seven layers of four operations under OP, each calling all four of the layer below: 4^7 paths through 28 operations.
    const below: SemanticProgramBinding[] = [];
    let layer: SemanticProgramBinding[] = [];
    for (let k = 7; k >= 1; k--) {
      layer = [1, 2, 3, 4].map((i) => childOf(10 * k + i, layer));
      below.push(...layer);
    }
    let looks = 0;
    const counted = { getLocalAgentMode: (address: string) => { looks++; return IDENTITIES.getLocalAgentMode(address); } };
    const gated = gateOperation(counted, [calling(approval(), layer), ...below], TERMS);
    if ('refused' in gated) throw new Error(gated.refused);
    // Each approval passed once, OP first; the caller's identity looked up once, and each executor's once per operation.
    expect(gated.approvals[0]!.operationIri).toBe(OP);
    expect(new Set(gated.approvals.map((a) => a.operationIri)).size).toBe(gated.approvals.length);
    expect(gated.approvals).toHaveLength(1 + 28);
    expect(looks).toBe(1 + gated.approvals.length);
  });

  it('refuses a shared child that nests over eight deep on any path to it, not only the first gated', () => {
    // child-1 calls child-2, ..., child-5 calls child-6. OP calls child-1, and also child-21, which calls it through child-22.
    let chain: SemanticProgramBinding[] = [childOf(6)];
    for (let n = 5; n >= 1; n--) chain = [childOf(n, [chain[0]!]), ...chain];
    const via22 = childOf(22, [chain[0]!]);
    const via21 = childOf(21, [via22]);
    expect('refused' in gate([calling(approval(), [chain[0]!]), ...chain])).toBe(false);
    expect(gate([calling(approval(), [chain[0]!, via21]), via21, via22, ...chain])).toMatchObject({ refused: 'its child operations nest over 8 deep' });
  });
});

describe("an operation's service id", () => {
  it('stays when its executor, callers or revision change, its children\'s too, and with its lists in any order', () => {
    const base = idOf([approval()]);
    expect(idOf([approval({ executorAgentAddress: OTHER_SELF })])).toBe(base);
    expect(idOf([approval({ allowedCallerAgentAddresses: [OTHER_SELF, SELF] })])).toBe(base);
    expect(idOf([approval({ authorizationRevision: 7 })])).toBe(base);
    expect(idOf([approval({}, { requiredTools: ['urn:dkg:tool:query', 'urn:example:tool:other'] })]))
      .toBe(idOf([approval({}, { requiredTools: ['urn:example:tool:other', 'urn:dkg:tool:query'] })]));
    const child = childOf(1);
    const withChild = idOf([calling(approval(), [child]), child]);
    // Re-approved to run as another identity, the child is pinned again by its new digest: what runs is the same.
    const reapproved = { ...child, executorAgentAddress: OTHER_SELF, allowedCallerAgentAddresses: [SELF, OTHER_SELF], authorizationRevision: 3 };
    expect(programBindingDigest(reapproved)).not.toBe(programBindingDigest(child));
    expect(idOf([calling(approval(), [reapproved]), reapproved])).toBe(withChild);
    const [one, two] = [childOf(1), childOf(2)];
    expect(idOf([calling(approval(), [one, two]), one, two])).toBe(idOf([calling(approval(), [two, one]), one, two]));
  });

  it('changes with what runs: its source, a grant, a limit, or a child', () => {
    const child = childOf(1);
    const childSource = childOf(1, [], { program: { ...child.program, sourceHash: sha('another child source') } });
    const childLimit = { ...child, typescript: { ...child.typescript!, maxCalls: 2 } };
    const program = approval().program;
    const ids = [
      idOf([approval()]),
      idOf([approval({ program: { ...program, sourceHash: sha('another source') } })]),
      idOf([approval({ program: { ...program, programIri: 'urn:example:program:hottest:2' } })]),
      idOf([approval({ query: pinOf(itemOf({ name: 'Other devices' })) })]),
      idOf([approval({ query: undefined })]),
      idOf([approval({}, { requiredTools: [] })]),
      idOf([approval({}, { maxCalls: 17 })]),
      idOf([approval({}, { maxConcurrency: 3 })]),
      idOf([approval({}, { timeoutMs: 19_999 })]),
      idOf([calling(approval(), [child]), child]),
      idOf([calling(approval(), [childSource]), childSource]),
      idOf([calling(approval(), [childLimit]), childLimit]),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('a call\'s invocation id', () => {
  it('is a version-8 UUID from its request digest, one per request', () => {
    const id = invocationIdOf(DIGEST);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(invocationIdOf(DIGEST)).toBe(id);
    expect(invocationIdOf(`0x${'cd'.repeat(32)}`)).not.toBe(id);
  });
});

describe("an operation's backend", () => {
  const store = { execution: (executionIri: string) => records.executions.get(executionIri) ?? null };
  let runtime: ConfiguredSemanticRuntimeService | null;
  let compile: ReturnType<typeof vi.fn>;
  let config: { programBindings: SemanticProgramBinding[] } | undefined;
  let logs: string[];
  const limits = () => ({ timeoutMs: 30_000, maxRows: 1_000, maxResultBytes: 1024 * 1024, signal: new AbortController().signal });
  /** The Graph Computer, its store and its TypeScript compiler. */
  const running = () => ({ store, typescript: { compile } }) as unknown as ConfiguredSemanticRuntimeService;
  /** `OP`'s program as stored: what `approval()` approves, asking for the tool scope its saved query grants. */
  const program = (over: Record<string, unknown> = {}) => ({
    contextGraphId: CG, programIri: PROGRAM, layer: 'vm', authorAgentAddress: SELF, language: 'typescript-v1', version: '1', source: SOURCE,
    requiredTools: ['urn:dkg:tool:query'], permittedPrograms: [], label: 'Hottest device', description: 'Called with a line; gives its hottest device',
    requestedPermissions: { graphId: CG, query: { selector: approval().query!.selector, outputSchema: approval().query!.outputSchema } }, ...over,
  });
  /** The `n`th child's program as stored, calling the programs `calls` names. */
  const childProgram = (n: number, calls: string[] = []) => ({
    ...program({ programIri: `urn:example:program:child-${n}`, source: `child ${n}`, requiredTools: [], permittedPrograms: calls }),
    requestedPermissions: undefined, label: undefined, description: undefined,
  });

  /** A node whose catalog holds `items` in Verifiable Memory, of a public graph its identities can read. */
  function nodeWith(items: QueryCatalogItem[] = [ITEM], over: Record<string, unknown> = {}) {
    return {
      ...IDENTITIES,
      getContextGraphOnChainPolicy: vi.fn(async () => ({ accessPolicy: 0 })),
      // The chain names no owner: a private graph is not one the node may sell.
      getContextGraphOnChainOwner: vi.fn(async () => undefined),
      getDefaultAgentAddress: vi.fn(() => SELF),
      canReadContextGraph: vi.fn(async () => true),
      query: vi.fn(async (_sparql: string, options: { view?: string }) => ({
        bindings: options.view === 'verifiable-memory' ? encodeQueryCatalogBindings(items) : [],
      })),
      store: { query: vi.fn(async () => ({ type: 'bindings', bindings: [] })) },
      ...over,
    } as unknown as DKGAgent;
  }
  const backendOf = (node = nodeWith()) =>
    graphOperationBackend(node, TERMS, { runtime: () => runtime, config: () => config as never }, (m) => logs.push(m));

  /**
   * A served call's execution record, as the Graph Computer keeps it: its execution, of its graph, and its journal's
   * receipt once it completed.
   */
  function record(invocationId: string, outputs: string[], over: { graph?: string; status?: 'completed' | 'active' | 'failed' } = {}) {
    const executionIri = `urn:sr:execution:${invocationId}`;
    const status = over.status ?? 'completed';
    records.executions.set(executionIri, { status, partitionId: hashParts([over.graph ?? CG]) });
    if (status === 'completed') records.receipts.set(executionIri, { contextGraphId: over.graph ?? CG, outputs });
  }

  beforeEach(() => {
    records.executions.clear();
    records.receipts.clear();
    compile = vi.fn(async () => ({}));
    runtime = running();
    config = { programBindings: [approval()] };
    logs = [];
    invoke.mockReset();
    loadProgram.mockReset();
    loadProgram.mockResolvedValue(program());
  });

  async function described(): Promise<GraphOperationDefinition> {
    const definition = await backendOf().describe();
    if (definition?.kind !== 'graph-operation') throw new Error('not described');
    return definition;
  }

  it('describes an operation that passes the gate: its program by its source hash, what it runs, its name and description', async () => {
    const node = nodeWith();
    const definition = await backendOf(node).describe() as GraphOperationDefinition;
    const gated = gate([approval()]);
    if ('refused' in gated) throw new Error(gated.refused);
    expect(definition).toEqual({
      kind: 'graph-operation', contextGraphId: CG, operationIri: OP, programIri: PROGRAM, sourceHash: sha(SOURCE), grants: gated.grants,
      grantsDigest: gated.grantsDigest, name: 'Hottest device', description: 'Called with a line; gives its hottest device',
    });
    expect(isCanonicalDefinition(definition)).toBe(true);
    expect(callServiceIdOf(definition)).toBe(serviceIdOf(gated, TERMS));
    expect(loadProgram).toHaveBeenCalledWith(node, CG, PROGRAM, 'vm', SELF);
    // Compiled when read: no call waits for the compiler.
    expect(compile).toHaveBeenCalledWith(SOURCE);
    loadProgram.mockResolvedValue(program({ label: undefined, description: undefined }));
    expect(await backendOf().describe()).toMatchObject({ name: OP });
    expect('description' in (await backendOf().describe())!).toBe(false);
  });

  it.each([
    ['the Graph Computer is off', () => { runtime = null; }, /the Graph Computer is off/],
    ['it has no settings', () => { config = undefined; }, /the Graph Computer is off/],
    ['the gate refuses it', () => { config = { programBindings: [approval({ sparqlRead: { toolIri: 'urn:x:y' } as never })] }; }, /SPARQL of its own/],
    ['a graph it reads may not be sold', (o: Record<string, unknown>) => { o.getContextGraphOnChainPolicy = vi.fn(async () => ({ accessPolicy: 1 })); }, /cg-sold is not a graph this node may sell/],
    ['its executor cannot read it', (o: Record<string, unknown>) => { o.canReadContextGraph = vi.fn(async () => false); }, /cannot read cg-sold/],
    ['its saved query is gone', (o: Record<string, unknown>) => { o.items = []; }, /a saved query that is not the one approved/],
    ['its saved query changed', (o: Record<string, unknown>) => { o.items = [{ ...ITEM, sparql: 'SELECT ?d WHERE { ?d ?p ?o }' }]; }, /not the one approved/],
    ['its saved query runs on Working Memory', () => {
      const wm = itemOf({ view: 'working-memory' });
      config = { programBindings: [approval({ query: pinOf(wm) })] };
      return { items: [wm] };
    }, /does not run on Verifiable Memory/],
    ['its program is another', () => { loadProgram.mockResolvedValue(program({ source: 'export function run() {}' })); }, /its program is not the one approved/],
    ['its program has another author', () => { loadProgram.mockResolvedValue(program({ authorAgentAddress: STRANGER })); }, /not the one approved/],
    ['its program calls other programs', () => { loadProgram.mockResolvedValue(program({ permittedPrograms: ['urn:example:program:other'] })); }, /not the one approved/],
    ['its program is not TypeScript', () => { loadProgram.mockResolvedValue(program({ language: 'sexpr-v1' })); }, /not the one approved/],
    ['its program cannot be found', () => { loadProgram.mockRejectedValue(new SemanticProgramError('PROGRAM_NOT_FOUND', 'Program not found', 404)); }, /its program cannot run: PROGRAM_NOT_FOUND/],
    ['its program asks for other tools than approved', () => { loadProgram.mockResolvedValue(program({ requestedPermissions: undefined })); }, /cannot run: PROGRAM_BINDING_TOOL_FORBIDDEN/],
    ['its program does not compile', () => { compile.mockRejectedValue(new TypeScriptCompilationFailure('TYPESCRIPT_COMPILATION_FAILED: unexpected token')); }, /its program cannot run: PROGRAM_COMPILATION_FAILED/],
    ['the node runs no TypeScript programs', () => { runtime = { store } as unknown as ConfiguredSemanticRuntimeService; }, /cannot run: TYPESCRIPT_RUNTIME_UNAVAILABLE/],
    ['a program it calls is not the one approved', () => {
      const child = childOf(1);
      config = { programBindings: [calling(approval(), [child]), child] };
      loadProgram.mockImplementation(async (_node: unknown, _graph: string, programIri: string) =>
        (programIri === PROGRAM ? program({ permittedPrograms: [child.program.programIri] }) : { ...childProgram(1), source: 'another child' }));
    }, /the program of urn:example:operation:child-1 is not the one approved/],
  ])('describes none when %s, and says why once', async (_why, change, message) => {
    const over: Record<string, unknown> = {};
    const items = (change(over) as { items?: QueryCatalogItem[] } | undefined)?.items ?? (over.items as QueryCatalogItem[] | undefined);
    delete over.items;
    const backend = backendOf(nodeWith(items ?? [ITEM], over));
    expect(await backend.describe()).toBeNull();
    expect(await backend.describe()).toBeNull();
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(message);
  });

  it('reads programs beside each other, so one slow to read holds no other operation back, and takes compiles in turn', async () => {
    const other = childOf(2);
    config = { programBindings: [approval(), other] };
    const backendFor = (operationIri: string) =>
      graphOperationBackend(nodeWith(), { ...TERMS, operationIri }, { runtime: () => runtime, config: () => config as never }, (m) => logs.push(m));
    const soon = <T>(promise: Promise<T>) => Promise.race([promise, new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), 1_000))]);
    let release!: () => void, reading!: () => void;
    const slowRead = new Promise<void>((resolve) => { release = resolve; });
    const readBegun = new Promise<void>((resolve) => { reading = resolve; });
    loadProgram.mockImplementation(async (_node: unknown, _graph: string, programIri: string) => {
      if (programIri !== PROGRAM) return childProgram(2);
      reading();
      await slowRead;
      return program();
    });
    const first = backendFor(OP).describe();
    try {
      // The first's program is being read, and is not yet: the other's is read, checked and compiled meanwhile.
      await readBegun;
      expect(await soon(backendFor(other.operationIri).describe())).toMatchObject({ operationIri: other.operationIri });
    } finally {
      release();
    }
    expect(await first).toMatchObject({ operationIri: OP });
    // Read at once, their programs are compiled one after the other: the compiler is never asked for two by the reads.
    let compiles = 0, most = 0;
    compile.mockClear();
    compile.mockImplementation(async () => {
      most = Math.max(most, ++compiles);
      await new Promise((resolve) => setTimeout(resolve, 20));
      compiles--;
      return {};
    });
    await Promise.all([backendFor(OP).describe(), backendFor(other.operationIri).describe()]);
    expect(compile).toHaveBeenCalledTimes(2);
    expect(most).toBe(1);
  });

  /** `OP` calling a child operation of another graph, `cg-child`: both approved, and their programs stored as approved. */
  function callingAcross(): void {
    const child = childOf(1, [], {
      contextGraphId: 'cg-child',
      program: { contextGraphId: 'cg-child', programIri: 'urn:example:program:child-1', programLayer: 'vm', authorAgentAddress: SELF, sourceHash: sha('child 1') },
    });
    config = { programBindings: [calling(approval(), [child]), child] };
    loadProgram.mockImplementation(async (_node: unknown, _graph: string, programIri: string) =>
      (programIri === PROGRAM ? program({ permittedPrograms: [child.program.programIri] }) : childProgram(1)));
  }
  /** A node whose `graph` alone is private and not its own, its identities still able to read it. */
  const sellingAllBut = (graph: string) =>
    nodeWith([ITEM], { getContextGraphOnChainPolicy: vi.fn(async (g: string) => ({ accessPolicy: g === graph ? 1 : 0 })) });

  it('describes none when a child it calls is of a graph the node may not sell, though its own graph may be sold', async () => {
    callingAcross();
    // Both graphs may be sold: it is described.
    expect(await backendOf().describe()).toMatchObject({ kind: 'graph-operation', operationIri: OP });
    // The child's graph alone may not be: none, for the child's graph.
    expect(await backendOf(sellingAllBut('cg-child')).describe()).toBeNull();
    expect(logs.at(-1)).toMatch(/cg-child is not a graph this node may sell/);
  });

  it('says again why it cannot be sold once it could be in between', async () => {
    const backend = backendOf();
    runtime = null;
    await backend.describe();
    runtime = running();
    expect(await backend.describe()).not.toBeNull();
    runtime = null;
    await backend.describe();
    expect(logs).toHaveLength(2);
  });

  it('checks and compiles each program of the operations it calls when it is read', async () => {
    const grandchild = childOf(2);
    const child = childOf(1, [grandchild]);
    config = { programBindings: [calling(approval(), [child]), child, grandchild] };
    const stored: Record<string, unknown> = {
      [PROGRAM]: program({ permittedPrograms: [child.program.programIri] }),
      [child.program.programIri]: childProgram(1, [grandchild.program.programIri]),
      [grandchild.program.programIri]: childProgram(2),
    };
    loadProgram.mockImplementation(async (_node: unknown, _graph: string, programIri: string) => stored[programIri]);
    expect(await backendOf().describe()).toMatchObject({ kind: 'graph-operation', name: 'Hottest device' });
    expect(compile.mock.calls.map(([text]) => text)).toEqual([SOURCE, 'child 1', 'child 2']);
  });

  it('checks the programs of operations read at once one at a time, so the compiler is never busy for a read', async () => {
    let [now, most] = [0, 0];
    compile.mockImplementation(async () => {
      most = Math.max(most, ++now);
      await new Promise((resolve) => setTimeout(resolve, 5));
      now -= 1;
      return {};
    });
    const definitions = await Promise.all([backendOf(), backendOf(), backendOf()].map((b) => b.describe()));
    expect(definitions.every((d) => d?.kind === 'graph-operation')).toBe(true);
    expect([compile.mock.calls.length, most]).toEqual([3, 1]);
  });

  it('passes a read\'s signal to its graph checks and catalog reads, and a call\'s to its own; a stopped read never compiles', async () => {
    const node = nodeWith();
    const read = new AbortController();
    const definition = await backendOf(node).describe(read.signal) as GraphOperationDefinition;
    expect(definition).toMatchObject({ operationIri: OP });
    expect(node.getContextGraphOnChainPolicy).toHaveBeenCalledWith(CG, { signal: read.signal });
    expect(node.query).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal: read.signal }));
    const of = limits();
    invoke.mockResolvedValue({ outputs: [] });
    await backendOf(node).run(definition, [], of, { requestDigest: DIGEST, repeat: false });
    expect(node.getContextGraphOnChainPolicy).toHaveBeenLastCalledWith(CG, { signal: of.signal });
    // A read the seller stops while its compile waits its turn: that compile never starts, and the read fails.
    compile.mockClear();
    let release!: () => void;
    compile.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve({}); }));
    const first = backendOf().describe();
    await vi.waitFor(() => expect(compile).toHaveBeenCalledTimes(1));
    const stopped = new AbortController();
    const second = backendOf().describe(stopped.signal);
    stopped.abort();
    release();
    expect(await first).toMatchObject({ operationIri: OP });
    await expect(second).rejects.toThrow();
    expect(compile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a read fails', () => { loadProgram.mockRejectedValue(new Error('the store is busy')); }, 'the store is busy'],
    ['the compiler is busy', () => { compile.mockRejectedValue(new Error('TYPESCRIPT_COMPILER_CAPACITY')); }, 'TYPESCRIPT_COMPILER_CAPACITY'],
    // Its compiler says which failures are the program's own by their type, not their words.
    ['the compiler fails in the words of a compile failure, but not as one', () => {
      compile.mockRejectedValue(new Error('TYPESCRIPT_COMPILATION_FAILED: worded so, by a compiler that failed'));
    }, 'TYPESCRIPT_COMPILATION_FAILED'],
  ])('throws when %s, so the seller keeps what it read last', async (_why, change, message) => {
    change();
    await expect(backendOf().describe()).rejects.toThrow(message);
    expect(logs).toEqual([]);
  });

  it('runs a call as the node\'s identity, its invocation id from the request digest, pinned to the approval as it is', async () => {
    const definition = await described();
    invoke.mockResolvedValue({ outputs: ['{"device":"urn:example:device:001"}'] });
    const inputs = ['urn:example:line:A'];
    const of = limits();
    const asked = Date.now();
    expect(await backendOf().run(definition, inputs, of, { requestDigest: DIGEST, repeat: false })).toEqual(['{"device":"urn:example:device:001"}']);
    expect(invoke).toHaveBeenCalledWith(expect.anything(), runtime, CG, OP, invocationIdOf(DIGEST), config, SELF, {
      inputs, expectedBindingDigest: programBindingDigest(approval()), startBy: expect.any(Number), signal: of.signal,
      // Its saved queries join per asset, as a sold saved query does, whatever the node's own setting.
      querySemantics: 'per-asset',
    });
    // Its program, 20 s at most, must start within the first 10 s of the call's 30: the Graph Computer checks so just before.
    const { startBy } = invoke.mock.calls[0]![7] as { startBy: number };
    expect(startBy - asked).toBeGreaterThanOrEqual(10_000);
    expect(startBy - Date.now()).toBeLessThanOrEqual(10_000);
    // Re-approved with nothing that runs changed: the call runs that approval.
    const reapproved = approval({ authorizationRevision: 2, allowedCallerAgentAddresses: [SELF, OTHER_SELF] });
    config = { programBindings: [reapproved] };
    invoke.mockResolvedValue({});
    expect(await backendOf().run(definition, [], limits(), { requestDigest: DIGEST, repeat: false })).toEqual([]);
    expect(invoke.mock.calls[1]![7]).toMatchObject({ inputs: [], expectedBindingDigest: programBindingDigest(reapproved) });
  });

  it.each([
    ['runs something else', () => { config = { programBindings: [approval({}, { maxCalls: 99 })] }; }],
    ['no longer passes the gate', () => { config = { programBindings: [approval({ enabled: false })] }; }],
  ])('runs nothing once its approval %s', async (_why, change) => {
    const definition = await described();
    change();
    await expect(backendOf().run(definition, [], limits(), { requestDigest: DIGEST, repeat: false })).rejects.toThrow(/no longer runs what was sold/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([[CG], ['cg-child']])('runs nothing once %s, a graph it reads, may no longer be sold; a repeat is answered from its record', async (graph) => {
    callingAcross();
    const definition = await described();
    // Its owner or policy changed since it was read, its executor still able to read it.
    const now = backendOf(sellingAllBut(graph));
    await expect(now.run(definition, [], limits(), { requestDigest: DIGEST, repeat: false })).rejects.toThrow(`${graph} is no longer a graph this node may sell`);
    expect(invoke).not.toHaveBeenCalled();
    record(invocationIdOf(DIGEST), ['{"device":"urn:example:device:001"}']);
    expect(await now.run(definition, [], limits(), { requestDigest: DIGEST, repeat: true })).toEqual(['{"device":"urn:example:device:001"}']);
  });

  it('starts nothing once the seller stopped waiting for the call, its graph\'s policy read after that', async () => {
    const definition = await described();
    let answer: ((policy: { accessPolicy: number }) => void) | undefined;
    const slow = nodeWith([ITEM], { getContextGraphOnChainPolicy: vi.fn(() => new Promise((resolve) => { answer = resolve; })) });
    const controller = new AbortController();
    const running = backendOf(slow).run(definition, [], { ...limits(), signal: controller.signal }, { requestDigest: DIGEST, repeat: false });
    await vi.waitFor(() => expect(answer).toBeDefined());
    // Its time runs out while the policy is read: the seller stops waiting, and then the graph may be sold.
    controller.abort();
    answer!({ accessPolicy: 0 });
    await expect(running).rejects.toThrow(/too little of the call's time is left for its run/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('starts nothing that could outlast the call, once its checks took more of its time than the run leaves', async () => {
    const definition = await described();
    let now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      // Its program may take 20 s of the call's 30 s: a policy read of 15 s leaves too little.
      const slow = nodeWith([ITEM], { getContextGraphOnChainPolicy: vi.fn(async () => { now += 15_000; return { accessPolicy: 0 }; }) });
      await expect(backendOf(slow).run(definition, [], limits(), { requestDigest: DIGEST, repeat: false })).rejects.toThrow(/too little of the call's time/);
      expect(invoke).not.toHaveBeenCalled();
      // One of 5 s leaves enough: it runs.
      invoke.mockResolvedValue({ outputs: [] });
      const quick = nodeWith([ITEM], { getContextGraphOnChainPolicy: vi.fn(async () => { now += 5_000; return { accessPolicy: 0 }; }) });
      expect(await backendOf(quick).run(definition, [], limits(), { requestDigest: DIGEST, repeat: false })).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it('runs nothing while the Graph Computer is off', async () => {
    const definition = await described();
    runtime = null;
    await expect(backendOf().run(definition, [], limits(), { requestDigest: DIGEST, repeat: false })).rejects.toThrow(/off/);
    await expect(backendOf().run(definition, [], limits(), { requestDigest: DIGEST, repeat: true })).rejects.toThrow(/off/);
  });

  it('answers that the program itself failed, saying nothing of how; refuses inputs it does not take; passes other failures on', async () => {
    const definition = await described();
    const run = () => backendOf().run(definition, ['x'], limits(), { requestDigest: DIGEST, repeat: false });
    const own = Object.assign(new SemanticProgramError('TYPESCRIPT_EXECUTION_FAILED', 'private row: 42', 422), { programFailed: true });
    invoke.mockRejectedValue(own);
    expect(await run()).toBe(OPERATION_FAILED);
    // Its host's failure, or a call's: the seller's, refused to retry.
    for (const failure of [
      new SemanticProgramError('TYPESCRIPT_EXECUTION_FAILED', 'TYPESCRIPT_EXECUTION_CAPACITY', 422),
      new SemanticProgramError('PROGRAM_BINDING_CHANGED', 'changed', 409),
      new Error('the store is down'),
    ]) {
      invoke.mockRejectedValue(failure);
      await expect(run()).rejects.toBe(failure);
    }
    invoke.mockRejectedValue(new SemanticProgramError('INVALID_PROGRAM_INPUTS', 'inputs', 400));
    const refused = await run().catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(CallRefused);
    expect(refused).toMatchObject({ code: 'BadRequest', message: 'the inputs are not a bounded JSON array' });
  });

  it('answers a repeat from the call\'s execution record, and runs nothing', async () => {
    const definition = await described();
    record(invocationIdOf(DIGEST), ['{"device":"urn:example:device:001"}']);
    expect(await backendOf().run(definition, ['x'], limits(), { requestDigest: DIGEST, repeat: true })).toEqual(['{"device":"urn:example:device:001"}']);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('recalls a served call\'s answer from its execution record with its approval withdrawn, reading nothing else', async () => {
    const FAILED = `0x${'ef'.repeat(32)}`;
    record(invocationIdOf(DIGEST), ['{"device":"urn:example:device:001"}']);
    record(invocationIdOf(FAILED), [], { status: 'failed' });
    // Its approval is gone, and nothing is described: the record alone answers.
    config = { programBindings: [] };
    const backend = backendOf();
    expect(await backend.describe()).toBeNull();
    expect(await backend.recall!({ requestDigest: DIGEST, repeat: true })).toEqual(['{"device":"urn:example:device:001"}']);
    // A call whose program failed is recalled as the fixed answer it was paid as.
    expect(await backend.recall!({ requestDigest: FAILED, repeat: true })).toBe(OPERATION_FAILED);
    await expect(backend.recall!({ requestDigest: `0x${'cd'.repeat(32)}`, repeat: true })).rejects.toBeInstanceOf(CallAnswerGone);
    runtime = null;
    await expect(backend.recall!({ requestDigest: DIGEST, repeat: true })).rejects.toThrow(/the Graph Computer is off/);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('answers a repeat of a call whose program failed with the same fixed answer, from its failed execution, and runs nothing', async () => {
    const definition = await described();
    record(invocationIdOf(DIGEST), [], { status: 'failed' });
    expect(await backendOf().run(definition, ['x'], limits(), { requestDigest: DIGEST, repeat: true })).toBe(OPERATION_FAILED);
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each([
    ['there is none', () => undefined],
    ['its execution did not complete', () => record(invocationIdOf(DIGEST), ['{}'], { status: 'active' })],
    ['it is of another graph', () => record(invocationIdOf(DIGEST), ['{}'], { graph: 'cg-other' })],
    ['its execution failed in another graph', () => record(invocationIdOf(DIGEST), [], { status: 'failed', graph: 'cg-other' })],
  ])('says a repeat\'s answer is gone when its record %s', async (_why, setUpRecord) => {
    const definition: CallDefinition = await described();
    setUpRecord();
    await expect(backendOf().run(definition, [], limits(), { requestDigest: DIGEST, repeat: true })).rejects.toBeInstanceOf(CallAnswerGone);
    expect(invoke).not.toHaveBeenCalled();
  });
});
