// SPDX-License-Identifier: Apache-2.0
// Drafts, imported sources and stored files belong to the agent that made them, until it shares or publishes them.
// The real routes run over a real agent and store; two agents of one node are members of one private context graph.
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DKGAgent, KaNumberAllocator } from '@origintrail-official/dkg-agent';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphAssertionUri, ExtractionPipelineRegistry, keccak256ContentHash, sha256ContentHash } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { handleFileServingRoutes } from '../src/daemon/routes/file-serving.js';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import type { ExtractionStatusRecord } from '../src/extraction-status.js';
import { FileStore } from '../src/file-store.js';
import { makeTestKaNumberStore } from '../../agent/test/_helpers/ka-allocator.js';
import { BOUNDARY, buildMultipart } from './import-file-test-helpers.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CG = 'agent-drafts-and-files';
const ARTIFACT = '/api/knowledge-assets/import-artifact';
const text = (name: string) => `# ${name}\n\nContent of ${name}.\n`;
const keccak = (content: string) => keccak256ContentHash(Buffer.from(content));

type Caller = string | 'operator' | 'operator-agent';

describe('drafts and files of one agent', () => {
  const store = new OxigraphStore();
  const extractionStatus = new Map<string, ExtractionStatusRecord>();
  let directory: string;
  let fileStore: FileStore;
  let agent: DKGAgent;
  let owner: string;
  let member: string;
  let outsider: string;

  async function call(caller: Caller, path: string, body?: object | Buffer) {
    const url = new URL(path, 'http://localhost');
    const req = Object.assign(new EventEmitter(), { method: body ? 'POST' : 'GET', aborted: false,
      headers: Buffer.isBuffer(body) ? { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` } : {},
      ...(body ? { __dkgPrebufferedBody: Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)) } : {}) });
    const res = Object.assign(new EventEmitter(), { statusCode: 0, body: '', destroyed: false, writableEnded: false,
      writeHead(status: number) { this.statusCode = status; }, setHeader() {},
      end(content: string | Buffer = '') { this.body = content.toString(); this.writableEnded = true; } });
    const agentAddress = caller === 'operator' || caller === 'operator-agent' ? outsider : caller;
    const ctx = { agent, req, res, url, path: url.pathname, fileStore, extractionStatus,
      extractionRegistry: new ExtractionPipelineRegistry(), assertionImportLocks: new Map(), config: {},
      authentication: requestAuthentication(caller === 'operator' ? { kind: 'nodeOperator' }
        : { kind: caller === 'operator-agent' ? 'operatorAgent' : 'agent', agentAddress }),
      requestAgentAddress: agentAddress } as unknown as RequestContext;
    await handleKnowledgeAssetsRoutes(ctx);
    if (!res.writableEnded) await handleFileServingRoutes(ctx);
    return { status: res.statusCode, body: res.body };
  }
  const asset = (name: string, suffix = '', query = '') =>
    `/api/knowledge-assets/${encodeURIComponent(name)}${suffix}?contextGraphId=${CG}${query}`;
  const importUri = (name: string, author = owner) => contextGraphAssertionUri(CG, author, name);

  async function importFile(caller: string, name: string, content = text(name), contentType = 'text/markdown') {
    const result = await call(caller, `/api/knowledge-assets/${name}/wm/import-file`, buildMultipart([
      { kind: 'text', name: 'contextGraphId', value: CG },
      { kind: 'file', name: 'file', filename: `${name}.md`, contentType, content: Buffer.from(content) }]));
    expect(result.status, result.body).toBe(200);
  }
  async function share(name: string, author: string) {
    await agent.assertion.finalize(CG, name, { agentAddress: author, authorAgentAddress: author });
    await agent.assertion.promote(CG, name, { agentAddress: author, authorAgentAddress: author });
  }

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'dkg-agent-files-'));
    fileStore = new FileStore(directory);
    agent = await DKGAgent.create({ name: CG, store, chainAdapter: new MockChainAdapter(),
      kaNumberAllocator: new KaNumberAllocator(makeTestKaNumberStore()), nodeRole: 'edge', listenHost: '127.0.0.1', listenPort: 0 });
    await agent.start();
    owner = (await agent.registerAgent('owner')).agentAddress;
    member = (await agent.registerAgent('member')).agentAddress;
    outsider = (await agent.registerAgent('outsider')).agentAddress;
    await agent.createContextGraph({ id: CG, name: CG, accessPolicy: 1, callerAgentAddress: owner, allowedAgents: [owner, member] });
    for (const name of ['notes', 'shared-report']) await importFile(owner, name);
    await importFile(owner, 'picture', 'not read', 'image/png');
    await importFile(member, 'copy', text('both'));
    await importFile(owner, 'original', text('both'));
    await agent.assertion.finalize(CG, 'notes', { agentAddress: owner, authorAgentAddress: owner });
    await share('shared-report', owner);
    // The records of the last imports leave the memory of the node after a day or a restart.
    extractionStatus.clear();
  }, 60_000);
  afterAll(async () => {
    try { await agent?.stop(); } finally { await store.close(); await rm(directory, { recursive: true, force: true }); }
  });

  describe('drafts', () => {
    it('gives an agent its own draft, also when it names itself in another letter case', async () => {
      for (const query of ['', `&agentAddress=${owner}`, `&agentAddress=${owner.toLowerCase()}`]) {
        const own = await call(owner, asset('notes', '/wm/quads', query));
        expect(own.status, own.body).toBe(200);
        expect(own.body).toContain('\\"notes\\"');
      }
    });

    it.each(['/wm/quads', '/wm'])('refuses the draft of another agent at %s, whether or not it is there', async (suffix) => {
      const answers = [];
      for (const name of ['notes', 'no-such-asset']) answers.push(await call(member, asset(name, suffix, `&agentAddress=${owner}`)));
      expect(answers[0]).toEqual({ status: 403, body: JSON.stringify({ error: 'Not authorized to read this context graph.' }) });
      expect(answers[1]).toEqual(answers[0]);
    });

    it.each(['operator', 'operator-agent'] as const)('lets the %s name any agent', async (caller) => {
      if (caller === 'operator-agent') await agent.inviteAgentToContextGraph(CG, outsider, owner);
      try {
        const draft = await call(caller, asset('notes', '/wm/quads', `&agentAddress=${owner}`));
        expect(draft.status, draft.body).toBe(200);
        expect(draft.body).toContain('\\"notes\\"');
      } finally {
        if (caller === 'operator-agent') await agent.removeAgentFromContextGraph(CG, outsider, owner);
      }
    });

    it('answers for the record of a foreign draft as for a name that is not there', async () => {
      const own = await call(owner, asset('notes'));
      expect(JSON.parse(own.body)).toMatchObject({ name: 'notes', status: 'wm-sealed' });
      const number = JSON.parse(own.body).kaNumber as string;
      const query = `&agentAddress=${owner}`;
      for (const suffix of ['', '/swm', '/vm']) {
        const foreign = await call(member, asset('notes', suffix, query));
        const missing = await call(member, asset('no-such-asset', suffix, query));
        expect(foreign).toEqual({ status: 404, body: missing.body.replace('no-such-asset', 'notes') });
      }
      for (const suffix of ['', '/wm', '/wm/quads']) {
        const foreign = await call(member, asset(`${owner}:${number}`, suffix));
        const missing = await call(member, asset(`${owner}:987654`, suffix));
        expect(foreign).toEqual({ status: 404, body: missing.body.replace('987654', number) });
      }
    });

    it('keeps the record of a shared asset open to the members of its graph', async () => {
      const record = await call(member, asset('shared-report', '', `&agentAddress=${owner}`));
      expect(record.status, record.body).toBe(200);
      expect(JSON.parse(record.body)).toMatchObject({ name: 'shared-report', status: 'swm-shared' });
    });
  });

  describe('sources of imports', () => {
    const reads = (name: string, hash = keccak(text(name)), uri = importUri(name)) => [
      ['/resolve', { contextGraphId: CG, assertionUri: uri }],
      ['/read', { contextGraphId: CG, assertionUri: uri, kind: 'source', hash }],
      ['/read-markdown', { contextGraphId: CG, assertionUri: uri }],
    ] as const;

    it('gives an agent the sources of its own imports, shared or not', async () => {
      for (const name of ['notes', 'shared-report']) for (const [route, body] of reads(name)) {
        const read = await call(owner, `${ARTIFACT}${route}`, body);
        expect(read.status, read.body).toBe(200);
        if (route === '/read') expect(JSON.parse(read.body)).toMatchObject({ status: 'local', bytesB64: Buffer.from(text(name)).toString('base64') });
        if (route === '/read-markdown') expect(JSON.parse(read.body)).toMatchObject({ markdown: text(name) });
      }
    });

    it('gives the members of the graph the sources of a shared import', async () => {
      for (const [route, body] of reads('shared-report')) {
        const read = await call(member, `${ARTIFACT}${route}`, body);
        expect(read.status, read.body).toBe(200);
        if (route === '/resolve') expect(JSON.parse(read.body).artifact).toMatchObject({ sourceFileName: 'shared-report.md', canReadMarkdown: true });
        if (route === '/read') expect(JSON.parse(read.body)).toMatchObject({ status: 'local' });
        if (route === '/read-markdown') expect(JSON.parse(read.body)).toMatchObject({ markdown: text('shared-report') });
      }
    });

    it('answers for an import that was not shared as for one that is not there', async () => {
      const missing = reads('no-such-import');
      for (const [index, [route, body]] of reads('notes').entries()) {
        const foreign = await call(member, `${ARTIFACT}${route}`, body);
        expect(foreign.status, foreign.body).toBe(404);
        expect(foreign).toEqual(await call(member, `${ARTIFACT}${route}`, missing[index][1]));
      }
      const wrongHash = await call(member, `${ARTIFACT}/resolve`, { contextGraphId: CG, assertionUri: importUri('notes'), fileHash: keccak('other') });
      expect(wrongHash.status).toBe(404);
    });

    it('does not take a local copy for a hash that only the request names', async () => {
      const read = (caller: string, name: string, hash: string) => call(caller, `${ARTIFACT}/read`,
        { contextGraphId: CG, assertionUri: importUri(name, caller), kind: 'source', hash, sourcePeerId: 'no-such-peer' });
      agent.fetchAndVerifyAssertionArtifact = async (params) => ({ response: { version: 1, contextGraphId: CG, assertionUri: params.assertionUri,
        kind: params.kind, hash: params.hash, offset: 0, unavailable: true } });
      const foreign = await read(member, 'mine', keccak(text('notes')));
      expect(foreign.status).toBe(200);
      expect(JSON.parse(foreign.body)).toMatchObject({ status: 'unavailable' });
      expect(foreign.body).not.toContain('bytesB64');
      const own = await read(owner, 'mine', keccak(text('notes')));
      expect(JSON.parse(own.body)).toMatchObject({ status: 'local' });
    });
  });

  describe('stored files', () => {
    const file = (hash: string) => `/api/file/${encodeURIComponent(hash)}`;

    it('gives an agent the files of its own imports under each form of the hash', async () => {
      const bytes = Buffer.from(text('notes'));
      for (const hash of [keccak(text('notes')), sha256ContentHash(bytes), sha256ContentHash(bytes).slice('sha256:'.length)]) {
        expect(await call(owner, file(hash))).toEqual({ status: 200, body: text('notes') });
      }
      expect(await call(owner, file(keccak('not read')))).toEqual({ status: 200, body: 'not read' });
    });

    it('answers for a file of another agent as for one that is not there', async () => {
      for (const content of [text('notes'), 'not read']) for (const hash of [keccak(content), sha256ContentHash(Buffer.from(content))]) {
        expect(await call(member, file(hash))).toEqual({ status: 404, body: JSON.stringify({ error: `File not found: ${hash}` }) });
      }
    });

    it('opens the file of a shared import to those who may read the graph', async () => {
      const hash = keccak(text('shared-report'));
      expect(await call(member, file(hash))).toEqual({ status: 200, body: text('shared-report') });
      expect((await call(outsider, file(hash))).status).toBe(404);
    });

    it('takes one import that allows the read as enough', async () => {
      for (const caller of [owner, member]) expect((await call(caller, file(keccak(text('both'))))).status).toBe(200);
      expect((await call(outsider, file(keccak(text('both'))))).status).toBe(404);
    });

    it.each(['operator', 'operator-agent'] as const)('gives the %s every file', async (caller) => {
      for (const content of [text('notes'), 'not read']) expect((await call(caller, file(keccak(content)))).body).toBe(content);
    });

    it('goes by the import record, not by what other content says about the file', async () => {
      const hash = keccak(text('notes'));
      await agent.assertion.create(CG, 'mention', { agentAddress: member });
      await agent.assertion.write(CG, 'mention', [
        { subject: importUri('mention', member), predicate: 'http://dkg.io/ontology/sourceFile', object: `urn:dkg:file:${hash}`, graph: '' },
        { subject: importUri('notes'), predicate: 'http://dkg.io/ontology/sourceFileHash', object: `"${hash}"`, graph: '' },
      ], { agentAddress: member });
      expect((await call(member, file(hash))).status).toBe(404);
      await share('mention', member);
      expect((await call(member, file(hash))).status).toBe(404);
      const read = await call(member, `${ARTIFACT}/read`, { contextGraphId: CG, assertionUri: importUri('mention', member), kind: 'source', hash });
      expect(read.body).not.toContain('bytesB64');
      expect((await call(owner, file(hash))).status).toBe(200);
    });

    it('gives an agent a file that only its own asset names, like that of a memory turn', async () => {
      const turn = await fileStore.put(Buffer.from('a turn'), 'text/markdown');
      await agent.assertion.create(CG, 'turn', { agentAddress: owner });
      await agent.assertion.write(CG, 'turn', [{ subject: 'urn:turn:1', predicate: 'http://dkg.io/ontology/sourceFile',
        object: `urn:dkg:file:${turn.keccak256}`, graph: '' }], { agentAddress: owner });
      expect(await call(owner, file(turn.keccak256))).toEqual({ status: 200, body: 'a turn' });
      expect((await call(member, file(turn.keccak256))).status).toBe(404);
    });

    it('finds the owner of a running import in the memory of the node', async () => {
      const running = await fileStore.put(Buffer.from('still running'), 'application/pdf');
      extractionStatus.set(importUri('running'), { status: 'in_progress', fileHash: running.keccak256, detectedContentType: 'application/pdf',
        pipelineUsed: null, tripleCount: 0, startedAt: new Date().toISOString() });
      expect((await call(owner, file(running.keccak256))).status).toBe(200);
      expect((await call(member, file(running.keccak256))).status).toBe(404);
    });
  });
});
