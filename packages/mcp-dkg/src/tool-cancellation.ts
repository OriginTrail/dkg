// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from 'node:async_hooks';
import { McpServer, type ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';

type Metadata = Parameters<ToolCallback>[0];
type InputCallback<Input> = (input: Input, metadata: Metadata) => ReturnType<ToolCallback>;

export class DkgToolServer extends McpServer {
  private readonly requests = new AsyncLocalStorage<AbortSignal>();
  readonly readRequestSignal = () => this.requests.getStore();

  private inputFree(callback: ToolCallback): ToolCallback {
    return metadata => this.requests.run(metadata.signal, callback, metadata);
  }

  private withInput<Input>(callback: InputCallback<Input>): InputCallback<Input> {
    return (input, metadata) => this.requests.run(metadata.signal, callback, input, metadata);
  }

  // The SDK's generic callback signature depends on the registered schema.
  private scoped<T extends ToolCallback | InputCallback<never>>(callback: T, hasInput: boolean): T {
    return (hasInput ? this.withInput(callback as InputCallback<never>) : this.inputFree(callback as ToolCallback)) as T;
  }

  override registerTool: McpServer['registerTool'] = (name, config, callback) => {
    const tool = super.registerTool(name, config, this.scoped(callback, config.inputSchema !== undefined));
    const update = tool.update.bind(tool);
    tool.update = patch => {
      const hasInput = patch.paramsSchema !== undefined || tool.inputSchema !== undefined;
      update(patch.callback ? { ...patch, callback: this.scoped(patch.callback, hasInput) } : patch);
    };
    return tool;
  };
}
