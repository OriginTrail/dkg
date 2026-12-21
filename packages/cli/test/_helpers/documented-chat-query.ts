// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const chatQueryPath = fileURLToPath(new URL('../../../../docs/use-dkg/working-memory/chat-working-memory.rq', import.meta.url));
export const documentedChatQuery = readFileSync(chatQueryPath, 'utf8');
