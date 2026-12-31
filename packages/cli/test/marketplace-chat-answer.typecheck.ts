// SPDX-License-Identifier: Apache-2.0
import type { ServerResponse } from 'node:http';
import type { Gateway, runCall } from '@origintrail-official/dkg-marketplace';
import { sendChatAnswer } from '../src/daemon/routes/marketplace-gateway.js';

declare const res: ServerResponse;
declare const chat: Awaited<ReturnType<Gateway['chatCompletion']>>;
declare const service: Awaited<ReturnType<typeof runCall>>;
sendChatAnswer(res, chat);
// @ts-expect-error Call-service success bodies cannot enter the chat encoder.
sendChatAnswer(res, service);
