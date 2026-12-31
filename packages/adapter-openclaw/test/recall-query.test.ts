// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ATTACHMENTS_HEADING, CHAT_CONTEXT_HEADING, EMPTY_TURN } from '../src/channel-turn-key.js';
import { recallQuery } from '../src/recall-query.js';

const json = (value: unknown) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
const before = [{ role: 'user', content: 'the message before' }, { role: 'assistant', content: 'an answer' }];

describe('recallQuery', () => {
  it.each([
    ['the new message as it is', 'where is the lantern?', 'where is the lantern?'],
    ['without the time', '[Sat 2026-12-26 00:05 UTC] where is the lantern?', 'where is the lantern?'],
    ['without the envelope of a channel', '[DKG UI Owner +2m Sat 2026-12-26 00:05 UTC] where is it?', 'where is it?'],
    ['without the details OpenClaw 2026.2.26 puts first',
      `Conversation info (untrusted metadata):\n${json({ sender: 'someone' })}\n\nReplied message (untrusted, for context):\n${json({ body: 'quoted\n\ntext' })}\n\nwhere is it?`, 'where is it?'],
    ['without the details OpenClaw 2026.12.21 puts first', `Conversation info: ⟦openclaw:ctx⟧\n${json({ sender: { id: 'owner' } })}\n\n[Sat 2026-12-26 00:05 UTC] where is it?`, 'where is it?'],
    ['without what our channel adds', `where is it?\n\n${CHAT_CONTEXT_HEADING}\n- target_context_graph: x\n\n${ATTACHMENTS_HEADING}\n- a.pdf`, 'where is it?'],
    ['nothing when our channel sends no text of the user', `${ATTACHMENTS_HEADING}\n- a.pdf`, ''],
    ['nothing for an empty chat turn', EMPTY_TURN, ''],
    ['the brackets and code of the user', '[draft] what does this do?\n\n```json\n{"a":1}\n```', '[draft] what does this do?\n\n```json\n{"a":1}\n```'],
  ])('gives %s', (_, prompt, expected) => {
    expect(recallQuery({ prompt, messages: before })).toBe(expected);
  });

  it('takes the text before anything was added, when OpenClaw sends it', () => {
    expect(recallQuery({ currentUserMessage: 'where is it?', prompt: 'the whole chat again: where is it?', messages: before })).toBe('where is it?');
  });

  it('does not go back to an earlier message when the new one has no text', () => {
    expect(recallQuery({ prompt: '', messages: before })).toBe('');
    expect(recallQuery({ currentUserMessage: '', prompt: 'the whole chat again', messages: before })).toBe('');
  });

  it('takes the last message of the user when the event has no other text', () => {
    expect(recallQuery({ messages: before })).toBe('the message before');
    expect(recallQuery({ messages: [] })).toBe('');
    expect(recallQuery(undefined)).toBe('');
  });
});
