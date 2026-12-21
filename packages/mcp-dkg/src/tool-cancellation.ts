// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const requests = new AsyncLocalStorage<AbortSignal>();

/** Install before the first tool registers the shared tools/call handler. */
export function bindToolCancellation(server: McpServer): void {
  const register = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = (schema, handle) => register(schema, (request, extra) =>
    requests.run(extra.signal, () => handle(request, extra)));
}

export function readRequestSignal(deadline: AbortSignal): AbortSignal {
  const caller = requests.getStore();
  return caller ? AbortSignal.any([caller, deadline]) : deadline;
}
