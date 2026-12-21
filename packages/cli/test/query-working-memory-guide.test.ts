// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { documentedChatQuery } from './_helpers/documented-chat-query.js';
import { CHAT, SCHEMA_ORG, createLegacyChatTurnWriter, legacySubject, scopedSubject } from './_helpers/legacy-chat-turn.js';
import { createPersistTurnFixture, turn, ASSISTANT_TEXT } from './_helpers/persist-turn-fixture.js';

let fixture: ReturnType<typeof createPersistTurnFixture>;
const { writeLegacyTurn, writeStoredTransition } = createLegacyChatTurnWriter(() => fixture);
const read = () => fixture.select(documentedChatQuery);
const session = () => 'openclaw:e2e:' + randomUUID();

beforeEach(async () => {
  fixture = createPersistTurnFixture();
  await fixture.start();
});
afterEach(async () => { await fixture.stop(); });

it('shows one original reply until recovery, then the latest stored completion', async () => {
  const id = randomUUID();
  const sid = session();
  const subject = scopedSubject(sid, id);
  const write = async (persistenceState: 'pending' | 'failed' | 'stored', assistantReply: string) => {
    const result = await fixture.persistTurn(turn(sid, id, {
      persistenceState, assistantReply, ...(persistenceState === 'failed' ? { failureReason: 'timeout' } : {}),
    }));
    expect(result.status).toBe(200);
  };
  const single = async (reply: string) => expect(await read()).toMatchObject([
    { turn: subject, reply: JSON.stringify(reply) },
  ]);
  await write('pending', 'in progress');
  await single('in progress');
  await write('failed', 'failure notice');
  await single('in progress');
  await write('stored', 'recovered');
  await single('recovered');
  const now = Date.now();
  await writeStoredTransition(subject, id, 'newest', new Date(now + 120_000));
  await writeStoredTransition(subject, id, 'older', new Date(now + 60_000));
  await single('newest');
  const tied = new Date(now + 180_000);
  await writeStoredTransition(subject, id, 'chosen', tied, 'b');
  await writeStoredTransition(subject, id, 'other', tied, 'a');
  await single('chosen');
});

it('includes direct stored turns and replyTo exchanges without a turn subject', async () => {
  const sid = session();
  const id = randomUUID();
  expect((await fixture.persistTurn(turn(sid, id))).status).toBe(200);
  await fixture.memoryManager.storeChatExchange(session(), 'no-id question', 'no-id answer');
  const rows = await read();
  expect(rows).toHaveLength(2);
  expect(rows.find(row => row.turn === scopedSubject(sid, id))?.reply).toBe(JSON.stringify(ASSISTANT_TEXT));
  const other = rows.find(row => row.user === '"no-id question"');
  expect(other?.turn).toBeUndefined();
  expect(other?.reply).toBe('"no-id answer"');
});

it('keeps the one legacy subject when a pending turn is completed', async () => {
  const sid = session();
  const id = randomUUID();
  await writeLegacyTurn(sid, id, {
    persistenceState: 'pending', userText: 'legacy question', assistantText: 'pending reply',
  });
  const single = async (reply: string) => expect(await read()).toEqual([
    { turn: legacySubject(id), user: '"legacy question"', reply: JSON.stringify(reply) },
  ]);
  await single('pending reply');
  const result = await fixture.persistTurn(turn(sid, id, {
    userMessage: 'legacy question', persistenceState: 'stored', assistantReply: 'final reply',
  }));
  expect(result.body).toMatchObject({ transitioned: true });
  await single('final reply');
});

it('leaves a legacy completion unassigned when only the session is ambiguous', async () => {
  const id = randomUUID();
  await writeLegacyTurn(session(), id, {
    persistenceState: 'pending', userText: 'one question', assistantText: 'original reply',
  });
  await fixture.agent.assertion.write('agent-context', 'chat-turns', [{
    subject: legacySubject(id), predicate: SCHEMA_ORG + 'isPartOf', object: CHAT + 'session:' + session(), graph: '',
  }], { agentAddress: fixture.agentAddress });
  await writeStoredTransition(legacySubject(id), id, 'ambiguous completion');
  expect(await read()).toMatchObject([{ turn: legacySubject(id), reply: '"original reply"' }]);
});

it.each([true, false])('leaves an ambiguous legacy completion unassigned (same session %s)', async same => {
  const id = randomUUID();
  const sid = session();
  for (const label of ['a', 'b']) {
    await writeLegacyTurn(same ? sid : session(), id, {
      persistenceState: 'pending', userText: 'q ' + label, assistantText: 'original ' + label,
    });
  }
  await writeStoredTransition(legacySubject(id), id, 'ambiguous completion');
  expect((await read()).map(row => [row.user, row.reply]).sort()).toEqual([
    ['"q a"', '"original a"'], ['"q b"', '"original b"'],
  ]);
});

it('returns the ten newest exchanges across sessions in descending publication order', async () => {
  const sessions = [session(), session()];
  const expected = [];
  for (let i = 0; i < 11; i++) {
    const id = randomUUID();
    const userText = 'q ' + i;
    const assistantText = 'answer ' + i;
    await writeLegacyTurn(sessions[i % 2]!, id, {
      persistenceState: 'stored', userText, assistantText,
    }, new Date(Date.UTC(2026, 0, 1, 0, i)));
    expected.unshift({ turn: legacySubject(id), user: JSON.stringify(userText), reply: JSON.stringify(assistantText) });
  }
  expect(await read()).toEqual(expected.slice(0, 10));
});

it('keeps stored completion in its session when another session reuses the same turn ID', async () => {
  const id = randomUUID();
  const first = session();
  const other = session();
  for (const sid of [first, other]) {
    const pending = turn(sid, id, { persistenceState: 'pending', assistantReply: 'waiting' });
    expect((await fixture.persistTurn(pending)).status).toBe(200);
  }
  expect((await fixture.persistTurn(turn(first, id, { persistenceState: 'stored', assistantReply: 'finished' }))).status).toBe(200);
  const rows = await read();
  expect(rows).toHaveLength(2);
  expect(rows.find(r => r.turn === scopedSubject(first, id))?.reply).toBe('"finished"');
  expect(rows.find(r => r.turn === scopedSubject(other, id))?.reply).toBe('"waiting"');
  await writeStoredTransition(scopedSubject(first, id), id, 'first done', new Date('2090-01-01T01:00:00Z'));
  await writeStoredTransition(scopedSubject(other, id), id, 'other done', new Date('2090-01-01T02:00:00Z'));
  const completed = await read();
  expect(completed).toHaveLength(2);
  expect(completed.find(r => r.turn === scopedSubject(first, id))?.reply).toBe('"first done"');
  expect(completed.find(r => r.turn === scopedSubject(other, id))?.reply).toBe('"other done"');
});

it('lets the operator select a legacy peer draft beside the current wallet by name', async () => {
  const { agent } = fixture;
  const agentAddress = '0x' + '11'.repeat(20);
  const contextGraphId = 'agent-context';
  expect(fixture.agentAddress).toBe(agent.peerId);
  const id = randomUUID();
  const sid = session();
  expect((await fixture.persistTurn(turn(sid, id))).status).toBe(200);
  // Simulate configuring a default wallet after the original chat was stored.
  Object.assign(agent, { defaultAgentAddress: agentAddress });
  const query = (owner: string) => agent.query(documentedChatQuery, {
    contextGraphId, view: 'working-memory', agentAddress: owner, assertionName: 'chat-turns',
  });
  expect((await query(agentAddress)).bindings).toEqual([]);
  expect((await query(agent.peerId)).bindings).toMatchObject([{ turn: scopedSubject(sid, id), reply: JSON.stringify(ASSISTANT_TEXT) }]);
});
