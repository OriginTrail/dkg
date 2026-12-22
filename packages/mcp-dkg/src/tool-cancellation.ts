// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export class DkgToolServer extends McpServer {
  private readonly requests = new AsyncLocalStorage<AbortSignal>();
  readonly readRequestSignal = () => this.requests.getStore();

  constructor(...args: ConstructorParameters<typeof McpServer>) {
    super(...args);
    const dispatch = this.server.setRequestHandler.bind(this.server);
    // Scope only tools/call. The SDK still owns argument parsing, callback
    // replacement, output validation and non-tool request handling.
    this.server.setRequestHandler = (schema, handler) => {
      if (!Object.is(schema, CallToolRequestSchema)) return dispatch(schema, handler);
      dispatch(schema, (request, extra) => this.requests.run(extra.signal, () => handler(request, extra)));
    };
  }
}
