import { afterEach, beforeEach, expect, it } from 'vitest';
import { OxigraphStore } from '../../storage/dist/index.js';
import { DKGQueryEngine } from '../../query/src/dkg-query-engine.js';
import { privacyQuestion, sharingSetting } from '../hooks/capture-chat.mjs';

/** The question the chat capture hook asks before it shares a turn, on the query engine itself. */
const ID = 'chat-privacy', ROOT = `did:dkg:context-graph:${ID}`;
const ME = '0x1111111111111111111111111111111111111111', OTHER = '0x2222222222222222222222222222222222222222';
const CHAT = 'http://dkg.io/ontology/chat/';
const SESSION = 'urn:dkg:chat:session:s1', TURN = `${SESSION}#turn:2`;
const draft = (owner: string, number: number) => `${ROOT}/chat/_working_memory/${owner}/${number}`;
const shared = (number: number) => `${ROOT}/chat/_shared_memory/${ME}/${number}`;

let store: OxigraphStore;
beforeEach(() => { store = new OxigraphStore(); });
afterEach(async () => { await store.close(); });

async function put(graph: string, subject: string, predicate: string, object: string) {
  await store.insert([{ graph, subject, predicate, object },
    { graph: `${ROOT}/_meta`, subject: `urn:registration:${graph}`, predicate: 'http://dkg.io/ontology/assertionGraph', object: graph }]);
}
const turnIn = (graph: string) => put(graph, TURN, `${CHAT}inSession`, SESSION);
const flagIn = (graph: string, value: string) => put(graph, SESSION, `${CHAT}privacy`, `"${value}"`);

async function ask(options: Record<string, unknown> = {}) {
  const { sparql, ...question } = privacyQuestion(SESSION, TURN);
  const { bindings } = await new DKGQueryEngine(store).query(sparql, {
    contextGraphId: ID, subGraphName: 'chat', draftAccess: { kind: 'owners', owners: [ME] }, ...question, ...options });
  return sharingSetting(bindings).setting;
}

it('finds the flag of the session in the caller\'s drafts', async () => {
  await turnIn(draft(ME, 2));
  await flagIn(draft(ME, 1), 'team');
  expect(await ask()).toBe('share');
  await flagIn(draft(ME, 3), 'private');
  expect(await ask()).toBe('private');
});

it('finds a flag in shared memory and in published data', async () => {
  await turnIn(draft(ME, 2));
  await flagIn(shared(1), 'team');
  expect(await ask()).toBe('share');
  await flagIn(`${ROOT}/chat/_verifiable_memory/${ME}/4`, 'private');
  expect(await ask()).toBe('private');
});

it('is unknown without a flag, and when the drafts are not read', async () => {
  await turnIn(draft(ME, 2));
  expect(await ask()).toBe('unknown');
  await flagIn(shared(1), 'team');
  expect(await ask({ draftAccess: { kind: 'owners', owners: [OTHER] } })).toBe('unknown');
  expect(await ask({ includeContextGraphPartitions: undefined })).toBe('unknown');
  expect(await ask({ subGraphName: 'notes' })).toBe('unknown');
});
