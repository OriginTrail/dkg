/**
 * Operations the daemon completes only in part, through the real client: the
 * tools say what is done, what is missing and what not to repeat. The answers
 * are the daemon's (tests/fixtures/partial-outcomes.json, which the OpenClaw
 * and Hermes adapters' tests use too).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { DkgClient } from '../src/client.js';
import { registerAssertionTools } from '../src/tools/assertions.js';
import { registerSetupTools } from '../src/tools/setup.js';
import { FakeServer, makeConfig } from './harness.js';

const outcomes = JSON.parse(readFileSync(
  new URL('../../../tests/fixtures/partial-outcomes.json', import.meta.url), 'utf-8',
)) as {
  oneShotShare: Array<{ case: string; httpStatus: number; running: boolean; answer: Record<string, unknown>; reply: string }>;
  oneShotShareCompleted: { httpStatus: number; answer: Record<string, unknown>; reply: string };
  oneShotShareInspectionRequired: { httpStatus: number; answer: Record<string, unknown>; reply: string };
  publishCatalogPending: { httpStatus: number; answer: Record<string, unknown>; warning: string };
};

function toolsWith(answers: Record<string, { status: number; body: unknown }>) {
  const paths: string[] = [];
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    const answer = answers[path];
    if (!answer) throw new Error(`unexpected request to ${path}`);
    return Response.json(answer.body, { status: answer.status, headers: answer.status === 503 ? { 'Retry-After': '1' } : {} });
  });
  const config = makeConfig({ defaultProject: 'team' });
  const server = new FakeServer();
  const client = new DkgClient({ config, fetcher });
  registerAssertionTools(server.asMcpServer(), client, config);
  registerSetupTools(server.asMcpServer(), client, config);
  return { server, paths };
}

const PUBLISH = '/api/knowledge-assets/notes/vm/publish';
const REGISTER = '/api/context-graph/register';

describe('a one-shot create whose share is not finished', () => {
  it.each(outcomes.oneShotShare)('says that the asset is created and sealed: $case', async ({ httpStatus, running, answer, reply }) => {
    const { server, paths } = toolsWith({ '/api/knowledge-assets': { status: httpStatus, body: answer } });
    const result = await server.call('dkg_knowledge_asset_create', {
      name: 'notes', quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }], alsoShareSwm: true,
    });
    expect(result.content[0].text).toBe(reply);
    expect(result.isError === true).toBe(!running);
    expect(paths).toEqual(['/api/knowledge-assets']);
  });

  it.each([
    ['says that the asset is shared when the job of the share has completed', outcomes.oneShotShareCompleted],
    ['names the job that has to be looked at when the share is not confirmed', outcomes.oneShotShareInspectionRequired],
  ])('%s', async (_case, { httpStatus, answer, reply }) => {
    const { server } = toolsWith({ '/api/knowledge-assets': { status: httpStatus, body: answer } });
    const result = await server.call('dkg_knowledge_asset_create', {
      name: 'notes', quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }], alsoShareSwm: true,
    });
    expect(result.content[0].text).toContain(reply);
    expect(result.content[0].text).not.toContain('did NOT reach');
    expect(result.isError).toBe(true);
  });

  it('still reports a create that did nothing as failed', async () => {
    const { server } = toolsWith({ '/api/knowledge-assets': {
      status: 503, body: { code: 'STORE_BUSY', error: 'The store is busy', retryable: true },
    } });
    const result = await server.call('dkg_knowledge_asset_create', {
      name: 'notes', quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }], alsoShareSwm: true,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^Failed to create knowledge asset: .*The store is busy/);
  });
});

describe('a publish whose catalog entry is pending', () => {
  it('says that the asset is published and must not be published again', async () => {
    const { httpStatus, answer, warning } = outcomes.publishCatalogPending;
    const { server } = toolsWith({ [PUBLISH]: { status: httpStatus, body: answer } });
    const result = await server.call('dkg_knowledge_asset_publish', { name: 'notes' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain(`PARTIAL publish of knowledge asset 'notes' (project 'team'): ${warning}`);
    // The whole answer is there: it is what the node operator completes the entry with.
    expect(result.content[0].text).toContain(JSON.stringify(answer, null, 2));
  });
});

describe('a registration refused because the name is taken', () => {
  const refusal = {
    status: 403,
    body: {
      code: 'CONTEXT_GRAPH_NAME_TAKEN',
      error: 'Context graph "team" was not registered and nothing was sent: its name is on chain as 7, registered by '
        + "0x2222222222222222222222222222222222222222. That is neither the graph's local curator nor the wallet this "
        + 'node registers with. Create the graph under another id.',
    },
  };

  it('stops the publish and gives the reason', async () => {
    const { server, paths } = toolsWith({ [REGISTER]: refusal, [PUBLISH]: { status: 200, body: { status: 'confirmed' } } });
    const result = await server.call('dkg_knowledge_asset_publish', { name: 'notes', registerIfNeeded: true });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Failed to register context graph');
    expect(result.content[0].text).toContain(refusal.body.error);
    expect(paths).toEqual([REGISTER]);
  });

  it('goes on to publish when the graph itself is registered already', async () => {
    const { server, paths } = toolsWith({
      [REGISTER]: { status: 409, body: { error: 'Context graph "team" is already registered on-chain (7)' } },
      [PUBLISH]: { status: 200, body: { status: 'confirmed', ual: 'did:dkg:evm:31337/0x1/7' } },
    });
    const result = await server.call('dkg_knowledge_asset_publish', { name: 'notes', registerIfNeeded: true });
    expect(result.isError).toBeFalsy();
    expect(paths).toEqual([REGISTER, PUBLISH]);
  });

  it('is an error of the register tool, not a graph that is registered already', async () => {
    const { server } = toolsWith({ [REGISTER]: refusal });
    const result = await server.call('dkg_context_graph_register', { contextGraphId: 'team' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(refusal.body.error);
  });
});
