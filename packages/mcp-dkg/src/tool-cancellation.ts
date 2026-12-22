// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer, type ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';

type Metadata = Parameters<ToolCallback>[0];
type InputCallback<Input> = (input: Input, metadata: Metadata) => ReturnType<ToolCallback>;

export class DkgToolServer extends McpServer {
  private readonly requests = new AsyncLocalStorage<AbortSignal>();
  readonly readRequestSignal = () => this.requests.getStore();

  // The SDK always passes metadata last, with or without validated input.
  private scoped<T extends ToolCallback | InputCallback<never>>(callback: T): T {
    const requests = this.requests;
    return new Proxy(callback, {
      apply(target, receiver, args) {
        const metadata: Metadata = args[args.length - 1];
        return requests.run(metadata.signal, () => Reflect.apply(target, receiver, args));
      },
    });
  }

  override registerTool: McpServer['registerTool'] = (name, config, callback) => {
    const tool = super.registerTool(name, config, this.scoped(callback));
    const update = tool.update.bind(tool);
    tool.update = patch => {
      update(patch.callback ? { ...patch, callback: this.scoped(patch.callback) } : patch);
    };
    return tool;
  };
}
