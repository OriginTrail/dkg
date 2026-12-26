// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatTurnWriter } from '../src/ChatTurnWriter.js';

describe('chats of our own channel in agent_end', () => {
  const agent = '0xab00000000000000000000000000000000000001';
  const turn = { sessionId: 's', messages: [{ role: 'user', content: 'a question' }, { role: 'assistant', content: 'an answer' }] };
  let stateDir: string, storeChatTurn: ReturnType<typeof vi.fn>, writer: ChatTurnWriter;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'agent-end-own-channel-'));
    storeChatTurn = vi.fn(async () => {});
    writer = new ChatTurnWriter({ client: { storeChatTurn } as any, logger: { debug() {}, info() {}, warn() {}, error() {} } as any, stateDir });
  });
  afterEach(() => { writer.flushSync(); rmSync(stateDir, { recursive: true, force: true }); });
  const end = async (ctx: Record<string, unknown>) => { await writer.onAgentEnd(turn as any, ctx); await new Promise((done) => setTimeout(done, 50)); };

  // The channel plugin stores these itself, in the memory of the agent they belong to.
  // `channelId: 'main'` is what OpenClaw 2026.12.21 sends: the conversation, not the channel.
  it.each([
    ["the node's own chat", { channelId: 'main', channel: 'dkg-ui', messageProvider: 'dkg-ui', sessionKey: 'agent:main:main' }],
    ["another agent's chat", { channelId: 'main', channel: 'dkg-ui', messageProvider: 'dkg-ui', sessionKey: `agent:main:dkg-ui:${agent}:owner` }],
    ['without the field channel', { channelId: 'main', messageProvider: 'dkg-ui', sessionKey: 'agent:main:main' }],
    ['with the session key alone', { channelId: 'main', sessionKey: `agent:main:dkg-ui:${agent}:owner` }],
    ['older OpenClaw: the channel in channelId', { channelId: 'dkg-ui', sessionKey: 'agent:main:main' }],
  ])('are not stored a second time (%s)', async (_, ctx) => {
    await end({ accountId: 'default', ...ctx });
    expect(storeChatTurn).not.toHaveBeenCalled();
  });

  it('leaves the turns of other channels alone', async () => {
    await end({ channelId: '4711', channel: 'telegram', messageProvider: 'telegram', accountId: 'default', sessionKey: 'agent:main:main' });
    expect(storeChatTurn).toHaveBeenCalledTimes(1);
  });
});
