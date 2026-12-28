export function savedEndpoint(config: { apiHost?: unknown; apiPort?: unknown }): { port: number; namedApi: string | null };
export function readTokenFile(tokenFile: string, configPath: string, nodeApi: string | null): { token: string | null; namedApi: string | null; error?: unknown };
export function notSentNote(file: string, api: string, tokenFolder?: string): string;
