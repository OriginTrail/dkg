// The types of what the devnet suites use of devnet.mjs, for pnpm typecheck:devnet:suites.
export interface Devnet { readonly dir: string }
export function openDevnet(options: { repoRoot: string; dir: string; apiPortBase: number; libp2pPortBase: number; adminToken?: string }): Devnet;
