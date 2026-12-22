// Types for initialize-check.mjs, which stays plain JavaScript so the
// release workflow runs it with no build.
export interface InitializeCheckOptions {
  /** Executable to start, for example `npx` or `process.execPath`. */
  command: string;
  args?: string[];
  /** Added to the current environment. */
  env?: Record<string, string>;
  /** Deadline for each MCP request (initialize, then ping). Default 120000. */
  timeoutMs?: number;
}
export interface ServerInfo {
  name: string;
  version: string;
  [key: string]: unknown;
}
export declare function checkInitialize(options: InitializeCheckOptions): Promise<ServerInfo>;
