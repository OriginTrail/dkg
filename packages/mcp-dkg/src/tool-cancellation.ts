// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const requests = new AsyncLocalStorage<AbortSignal>();

// Both built-in tools and adapters register here. The SDK passes request
// metadata last, including for tools with no arguments.
export class DkgToolServer extends McpServer {
  override registerTool: McpServer['registerTool'] = (name, config, handler) =>
    super.registerTool(name, config, new Proxy(handler, {
      apply(callback, receiver, args) {
        return requests.run(args.at(-1).signal, () => Reflect.apply(callback, receiver, args));
      },
    }));
}

export function readRequestSignal(deadline: AbortSignal): AbortSignal {
  const caller = requests.getStore();
  return caller ? AbortSignal.any([caller, deadline]) : deadline;
}
