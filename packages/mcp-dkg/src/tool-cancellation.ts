// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

// Scope the SDK's typed request dispatch, which surrounds schema validation
// and both initial and replacement callbacks, including tools without inputs.
export class DkgToolServer extends McpServer {
  private readonly requests = new AsyncLocalStorage<AbortSignal>();
  readonly readRequestSignal = () => this.requests.getStore();

  constructor(...args: ConstructorParameters<typeof McpServer>) {
    super(...args);
    const register = this.server.setRequestHandler.bind(this.server);
    this.server.setRequestHandler = (schema, handler) => register(schema, (request, extra) =>
      this.requests.run(extra.signal, () => handler(request, extra)));
  }
}
