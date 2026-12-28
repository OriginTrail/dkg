// SPDX-License-Identifier: Apache-2.0
import { ATTACHMENTS_HEADING, CHAT_CONTEXT_HEADING, EMPTY_TURN } from './channel-turn-key.js';
import { extractUserTextFromContent } from './dkg-node-plugin-helpers.js';

/** What OpenClaw may put in front of a message: details of the conversation, a quoted message, and the time. */
const DETAILS = /^[^\n]{1,80}(?:\(untrusted[^)\n]{0,60}\):|: ⟦openclaw:ctx⟧)[ \t]*\r?\n```json\r?\n[\s\S]*?\r?\n```\s*/;
const TIME = /^\[[^\]\n]{0,200}\d{4}-\d{2}-\d{2} \d{2}:\d{2}[^\]\n]{0,40}\]\s*/;
/** What our own channel puts behind it. */
const OURS = new RegExp(`(?:^|\\n\\n)(?:${CHAT_CONTEXT_HEADING}|${ATTACHMENTS_HEADING})[\\s\\S]*$`);

/**
 * What the user has just written, as the text to look up memories for in `before_prompt_build`.
 * OpenClaw sends the new message in `prompt`, on some paths also in `currentUserMessage`; `messages` holds
 * the chat before it and only counts when there is neither. An empty text means that there is nothing to look up.
 */
export function recallQuery(event: { currentUserMessage?: unknown; prompt?: unknown; messages?: unknown } | undefined): string {
  const sent = [event?.currentUserMessage, event?.prompt].find((text): text is string => typeof text === 'string');
  const messages: any[] = Array.isArray(event?.messages) ? event.messages : [];
  let text = (sent ?? extractUserTextFromContent([...messages].reverse().find(m => m?.role === 'user')?.content)).trim();
  while (DETAILS.test(text)) text = text.replace(DETAILS, '');
  text = text.replace(TIME, '').replace(OURS, '').trim();
  return text === EMPTY_TURN ? '' : text;
}
