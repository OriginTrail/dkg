// SPDX-License-Identifier: Apache-2.0
import { ContextGraphMembershipPersistScheduler } from '../src/context-graph-membership-persist-scheduler.js';

const scheduler = new ContextGraphMembershipPersistScheduler();
const strict: Promise<'applied'> = scheduler.enqueue('strict', async () => undefined, { strict: true });
const background = scheduler.enqueue('background', async () => undefined);
// @ts-expect-error A superseded background mutation is not a durable completion.
const durable: Promise<'applied'> = background;
void strict;
void durable;
