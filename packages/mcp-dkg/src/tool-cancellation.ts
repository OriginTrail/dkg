// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export class DkgToolServer extends McpServer {
  private readonly requests = new AsyncLocalStorage<AbortSignal>();
  readonly readRequestSignal = () => this.requests.getStore();

  // The SDK passes request metadata last, including for input-free tools.
  private scoped<T extends (...args: never[]) => unknown>(callback: T): T {
    return new Proxy(callback, {
      apply: (fn, receiver, args) => this.requests.run(args.at(-1).signal, () => Reflect.apply(fn, receiver, args)),
    });
  }

  override registerTool: McpServer['registerTool'] = (name, config, callback) => {
    const tool = super.registerTool(name, config, this.scoped(callback));
    const update = tool.update.bind(tool);
    tool.update = patch => update(patch.callback ? { ...patch, callback: this.scoped(patch.callback) } : patch);
    return tool;
  };
}
