/** Missing credentials are distinct from a reachable, unauthenticated status endpoint. */
export const MISSING_TOKEN_HELP = 'MCP server has no auth token; authenticated tools may return 401. Set DKG_HOME or DKG_TOKEN in the MCP client configuration (see dkg mcp setup --print-only).';

/** What to say when the token in a file is not sent to the selected address; null otherwise. */
export function heldBackTokenHelp(config: { api: string; token: string; heldBackTokenFile?: string }): string | null {
  if (!config.heldBackTokenFile) return null;
  const next = config.token
    ? 'The token from the environment is sent instead; it must be that node\'s own token.'
    : 'Set DKG_TOKEN to that node\'s own token.';
  return `The token in ${config.heldBackTokenFile} is not sent to ${config.api}: a token from a file goes only to this computer or to the address named with it. ${next}`;
}

export function missingTokenHttpHint(status: number, token: string, heldBack: string | null = null): string {
  if (status !== 401) return '';
  if (heldBack) return ` — ${heldBack}`;
  return token ? '' : ` — ${MISSING_TOKEN_HELP}`;
}
