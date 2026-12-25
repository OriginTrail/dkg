/**
 * Operations the daemon completes only in part: the tools say what is done,
 * what is missing and what not to repeat. The answers are the daemon's
 * (tests/fixtures/partial-outcomes.json, which the MCP and Hermes adapters'
 * tests use too).
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DkgNodePlugin } from '../src/DkgNodePlugin.js';
import type { OpenClawTool } from '../src/types.js';

const outcomes = JSON.parse(readFileSync(
  new URL('../../../tests/fixtures/partial-outcomes.json', import.meta.url), 'utf-8',
)) as {
  oneShotShare: Array<{ case: string; httpStatus: number; running: boolean; answer: Record<string, unknown>; reply: string }>;
  oneShotShareCompleted: { httpStatus: number; answer: Record<string, unknown>; reply: string };
  oneShotShareInspectionRequired: { httpStatus: number; answer: Record<string, unknown>; reply: string };
  publishCatalogPending: { httpStatus: number; answer: Record<string, unknown>; warning: string };
};

const CREATE = '/api/knowledge-assets';
const PUBLISH = '/api/knowledge-assets/notes/vm/publish';
const REGISTER = '/api/context-graph/register';
const scope = { context_graph_id: 'team', name: 'notes' };
const oneShot = { ...scope, quads: [{ subject: 'urn:s', predicate: 'urn:p', object: 'v' }], also_share_swm: true };

const originalFetch = globalThis.fetch;
let answers: Record<string, { status: number; body: unknown }>;
/** The tool's own requests. The plugin also looks the node up in the background, with GETs. */
let paths: string[];
let tools: Map<string, OpenClawTool>;

beforeEach(() => {
  answers = {};
  paths = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method !== 'POST') return Response.json({ error: 'Not found' }, { status: 404 });
    const path = new URL(String(input)).pathname;
    paths.push(path);
    const answer = answers[path];
    if (!answer) throw new Error(`unexpected request to ${path}`);
    return Response.json(answer.body, { status: answer.status });
  }) as typeof fetch;
  tools = new Map();
  new DkgNodePlugin({ daemonUrl: 'http://localhost:9200' }).register({
    config: {}, registerTool: (tool) => { tools.set(tool.name, tool); }, registerHook: () => {}, on: () => {}, logger: {},
  });
});
afterEach(() => { globalThis.fetch = originalFetch; });

async function call(tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const result = await tools.get(tool)!.execute('call', args);
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

describe('a one-shot create whose share is not finished', () => {
  it.each(outcomes.oneShotShare)('says that the asset is created and sealed: $case', async ({ httpStatus, running, answer, reply }) => {
    answers[CREATE] = { status: httpStatus, body: answer };
    const result = await call('dkg_knowledge_asset_create', oneShot);
    if (running) {
      expect(result).toEqual({
        created: true, name: 'notes', assertionUri: answer.assertionUri, status: 'wm-sealed', sealed: true,
        publishReady: false, shareRunning: true, recoveryJobId: answer.recoveryJobId,
        recoveryStatusUrl: answer.recoveryStatusUrl, warning: reply,
      });
    } else {
      expect(result).toEqual({ error: reply });
    }
    expect(paths).toEqual([CREATE]);
  });

  it.each([
    ['says that the asset is shared when the job of the share has completed', outcomes.oneShotShareCompleted],
    ['names the job that has to be looked at when the share is not confirmed', outcomes.oneShotShareInspectionRequired],
  ])('%s', async (_case, { httpStatus, answer, reply }) => {
    answers[CREATE] = { status: httpStatus, body: answer };
    expect(await call('dkg_knowledge_asset_create', oneShot)).toEqual({ error: reply });
  });

  it('still reports a create that did nothing as failed', async () => {
    answers[CREATE] = { status: 503, body: { code: 'STORE_BUSY', error: 'The store is busy', retryable: true } };
    const result = await call('dkg_knowledge_asset_create', oneShot);
    expect(result.error).toContain('The store is busy');
    expect(result.error).not.toContain('Created and sealed');
  });
});

describe('a publish whose catalog entry is pending', () => {
  it('says that the asset is published and must not be published again', async () => {
    const { httpStatus, answer, warning } = outcomes.publishCatalogPending;
    answers[PUBLISH] = { status: httpStatus, body: answer };
    const { error, ...published } = answer;
    expect(error).toBeTruthy();
    expect(await call('dkg_knowledge_asset_publish', scope)).toEqual({ ...published, partial: true, warning });
  });
});

describe('a registration refused because the name is taken', () => {
  const refused = 'was not registered and nothing was sent: its name is on chain as 7, and its id or metadata names '
    + '0x2222222222222222222222222222222222222222 as its curator, not 0x1111111111111111111111111111111111111111. '
    + 'Create the graph under another id.';

  it.each([
    ['as the node words it', `Context graph "team" ${refused}`],
    ['whatever its text says', `Context graph "already registered" ${refused}`],
  ])('stops the publish and gives the reason, %s', async (_case, error) => {
    answers[REGISTER] = { status: 403, body: { error, code: 'CONTEXT_GRAPH_NAME_TAKEN' } };
    answers[PUBLISH] = { status: 200, body: { status: 'confirmed' } };
    const result = await call('dkg_knowledge_asset_publish', { ...scope, register_if_needed: true });
    expect(result.error).toContain('its name is on chain as 7');
    expect(paths).toEqual([REGISTER]);
  });

  it('goes on to publish when the graph itself is registered already', async () => {
    answers[REGISTER] = { status: 409, body: { error: 'Context graph "team" is already registered on-chain (7)' } };
    answers[PUBLISH] = { status: 200, body: { status: 'confirmed', ual: 'did:dkg:evm:31337/0x1/7' } };
    const result = await call('dkg_knowledge_asset_publish', { ...scope, register_if_needed: true });
    expect(result).toEqual({ status: 'confirmed', ual: 'did:dkg:evm:31337/0x1/7' });
    expect(paths).toEqual([REGISTER, PUBLISH]);
  });
});
