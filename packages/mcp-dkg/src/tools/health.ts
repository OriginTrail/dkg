/**
 * Node-health diagnostic tools.
 *
 * Wave-2 P2 adds (audit §7 items 6 + 7). Trivial wrappers over
 * `GET /api/status` and `GET /api/wallets/balances` — diagnostic /
 * pre-publish "do I have funds" reads with no input parameters.
 *
 * Mirrors the OpenClaw adapter's `dkg_status` + `dkg_wallet_balances`
 * (`DkgNodePlugin.ts:1899-1914`) byte-for-byte on shape so an agent
 * reading either surface sees the same diagnostic output.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { DkgClient } from '../client.js';
import type { DkgConfig } from '../config.js';
import { MISSING_TOKEN_HELP, heldBackTokenHelp } from '../auth-diagnostics.js';

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });
const errResult = (text: string): ToolResult => ({
  content: [{ type: 'text', text }],
  isError: true,
});

/** The scheme and host of an RPC endpoint; its path and query stay out of the conversation. */
function endpointHost(rpcUrl: string | null | undefined): string | null {
  if (!rpcUrl || !URL.canParse(rpcUrl)) return null;
  const { protocol, host } = new URL(rpcUrl);
  return `${protocol}//${host}`;
}

/** An error's text without the RPC endpoints in it. */
const withoutEndpoints = (text: string): string => text.replace(/https?:\/\/[^\s,)'"]+/gi, '[rpc]');

const formatError = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export function registerHealthTools(
  server: McpServer,
  client: DkgClient,
  config: DkgConfig,
): void {
  // ── dkg_status ──────────────────────────────────────────────────
  server.registerTool(
    'dkg_status',
    {
      title: 'DKG Node Status',
      description:
        'Show DKG node status: peer ID, connected peers and ' +
        'multiaddrs. Call this to verify the daemon is ' +
        'running and to diagnose connectivity issues.',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      try {
        const status = await client.getStatus();
        // Render a compact JSON block — the daemon's status payload
        // shape is stable and readable as JSON; no need to flatten
        // into prose here.
        return ok(`DKG node status:\n\n\`\`\`json\n${JSON.stringify({ ...status, mcpAuth: config.token ? { state: 'token-configured', verified: false } : { state: 'missing-token', guidance: heldBackTokenHelp(config) ?? MISSING_TOKEN_HELP } }, null, 2)}\n\`\`\``);
      } catch (e) {
        return errResult(`Failed to fetch node status: ${formatError(e)}`);
      }
    },
  );

  // ── dkg_peer_info ───────────────────────────────────────────────
  //
  // Surfaces the per-peer diagnostic snapshot — open connections (with
  // direction, transport, limited flag), peerStore contents, outbox
  // state, and the `getConnectionsReturnsForPeer` discrepancy field
  // that reveals the Window D class of libp2p asymmetric reachability
  // bugs (an inbound circuit-relay connection is open, but
  // `libp2p.getConnections(peerId)` returns 0 ⇒ `dialProtocol` will
  // fail with "no valid addresses for peer" until DHT-walk eventually
  // re-primes peerStore). The May 2026 Miles↔Lex soak postmortem
  // motivated this surface so the diagnostic doesn't require grepping
  // daemon.log to triage.
  server.registerTool(
    'dkg_peer_info',
    {
      title: 'Per-Peer Diagnostics',
      description:
        'Diagnose connectivity to a specific peer. Returns open ' +
        'connections (direction + transport + limited flag), peerStore ' +
        'contents, outbox state, and a `getConnectionsReturnsForPeer` ' +
        "field that diverges from `rawConnectionCount` when libp2p's " +
        'peerId-keyed lookup is filtering out connections the raw walk ' +
        'can see (the smoking-gun signature for the "inbound circuit ' +
        'open but outbound dial fails" class of asymmetric reachability ' +
        'bugs).',
      inputSchema: {
        peerId: z.string().describe(
          'The libp2p peer ID to diagnose (a base58btc or base32 string, ' +
            'typically starting with `12D3Koo…`). Names are NOT accepted ' +
            'here — resolve first with `dkg_list_agents` if needed.',
        ),
      },
    },
    async ({ peerId }): Promise<ToolResult> => {
      try {
        const info = await client.getPeerInfo(peerId);
        return ok(
          `Peer ${peerId} diagnostics:\n\n\`\`\`json\n${JSON.stringify(info, null, 2)}\n\`\`\``,
        );
      } catch (e) {
        return errResult(`Failed to fetch peer info for ${peerId}: ${formatError(e)}`);
      }
    },
  );

  // ── dkg_wallet_balances ─────────────────────────────────────────
  server.registerTool(
    'dkg_wallet_balances',
    {
      title: 'Wallet Balances',
      description:
        'Check TRAC and ETH token balances for the node\'s operational ' +
        'wallets. Use before publishing to verify sufficient funds. ' +
        'Returns the balances of each wallet, the chain id and the host of the RPC endpoint ' +
        'if the node names it. With the node operator\'s ' +
        'token each wallet is named by its address, otherwise by a number.',
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      try {
        const result = await client.getWalletBalances();
        if (result.error) {
          return errResult(`Wallet balance probe failed: ${withoutEndpoints(result.error)}`);
        }
        // The node names the address to top up to its operator; for an agent's token it is null.
        const lines = result.balances.map(
          (b, index) => `- **${b.address ?? `Wallet ${index + 1}`}** — ${b.eth} ETH · ${b.trac} ${b.symbol || 'TRAC'}`,
        );
        const endpoint = endpointHost(result.rpcUrl);
        const chain = result.chainId !== null
          ? `\n\nChain: ${result.chainId}${endpoint ? ` · RPC: ${endpoint}` : ''}`
          : '';
        const body = lines.length
          ? lines.join('\n')
          : '_(no operational wallets found)_';
        return ok(`Wallet balances:\n\n${body}${chain}`);
      } catch (e) {
        return errResult(`Failed to fetch wallet balances: ${formatError(e)}`);
      }
    },
  );
}
