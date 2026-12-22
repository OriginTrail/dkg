// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const requests = new AsyncLocalStorage<AbortSignal>();

// The SDK passes request metadata last, including for tools with no arguments.
function inRequest<T extends (...args: any[]) => unknown>(handler: T): T {
  return new Proxy(handler, {
    apply(callback, receiver, args) {
      return requests.run(args.at(-1).signal, () => Reflect.apply(callback, receiver, args));
    },
  });
}

export class DkgToolServer extends McpServer {
  override registerTool: McpServer['registerTool'] = (name, config, handler) => {
    const tool = super.registerTool(name, config, inRequest(handler));
    const update = tool.update.bind(tool);
    tool.update = changes => update(changes.callback
      ? { ...changes, callback: inRequest(changes.callback) }
      : changes);
    return tool;
  };
}

export function readRequestSignal(): AbortSignal | undefined {
  return requests.getStore();
}
