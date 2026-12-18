// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';

const guide = readFileSync(new URL('../../../../docs/use-dkg/publish-and-query.md', import.meta.url), 'utf8');
const match = guide.match(/^dkg query agent-context --working-memory -q '([^']+)'$/m);
if (!match) throw new Error('Missing documented Working Memory command');
export const documentedChatQuery = match[1];
