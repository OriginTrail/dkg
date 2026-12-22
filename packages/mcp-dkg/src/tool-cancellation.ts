// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

// Install before the first tool is registered. The SDK installs one tools/call
// handler lazily and reuses it for callback replacements and input-free tools.
export class DkgToolServer extends McpServer {
  private readonly requests = new AsyncLocalStorage<AbortSignal>();
  readonly readRequestSignal = () => this.requests.getStore();

  constructor(...args: ConstructorParameters<typeof McpServer>) {
    super(...args);
    const register = this.server.setRequestHandler.bind(this.server);
    this.server.setRequestHandler = (schema, handler) => {
      if (!Object.is(schema, CallToolRequestSchema)) return register(schema, handler);
      return register(schema, (request, extra) =>
        this.requests.run(extra.signal, () => handler(request, extra)));
    };
  }
}
