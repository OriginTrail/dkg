import { describe, expect, it, vi } from 'vitest';
import { openClawTurnWriter } from '../src/daemon/routes/openclaw-persist-turn.js';
import { requestChatMemory } from '../src/daemon/memory-tool-context.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

describe('OpenClaw working-memory authority', () => {
  const self = '0x0000000000000000000000000000000000000002';
  const other = '0x0000000000000000000000000000000000000003';
  const forAgent = vi.fn((address: string) => ({ address }));
  const ctx = {
    memoryManager: { forAgent }, requestAgentAddress: other,
    authentication: requestAuthentication({ kind: 'agent', agentAddress: self }),
  } as unknown as RequestContext;

  it('keeps the authenticated identity even without an explicit address', () => {
    const memoryManager = requestChatMemory(ctx.memoryManager, ctx.authentication);
    expect(memoryManager).toEqual({ address: self });
    expect(openClawTurnWriter({ ...ctx, memoryManager }, {})).toEqual({ writer: memoryManager });
    expect(openClawTurnWriter(ctx, { agentAddress: self })).toEqual({ writer: { address: self } });
  });

  it('keeps anonymous callers on the default manager and rejects cross-agent selection', () => {
    const anonymous = { ...ctx, authentication: requestAuthentication({ kind: 'anonymous' }) };
    expect(openClawTurnWriter(anonymous, {})).toEqual({ writer: ctx.memoryManager });
    expect(openClawTurnWriter(anonymous, { agentAddress: self })).toMatchObject({ status: 403 });
  });

  it('refuses an alternate or malformed agent before opening a writer', () => {
    forAgent.mockClear();
    expect(openClawTurnWriter(ctx, { agentAddress: other })).toMatchObject({ status: 403 });
    expect(openClawTurnWriter(ctx, { agentAddress: 'bad' })).toMatchObject({ status: 400 });
    expect(forAgent).not.toHaveBeenCalled();
  });
});
