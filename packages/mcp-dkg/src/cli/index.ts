/**
 * `dkg-mcp` CLI — operator-facing onboarding commands.
 *
 * Co-resident with the MCP server in the same `dkg-mcp` binary. The
 * dispatcher in `index.ts` routes argv[2] to either CLI subcommand
 * or stdio MCP server.
 *
 * Operator-facing subcommands:
 *   join <invite-code> [opts]   Subscribe to a project + install workspace files
 *   status                      Show current install + project membership state
 *   help                        Print usage
 *
 * Planned for follow-up cycles (not in this PR's scope):
 *   sync                        Diff local install vs project's current manifest
 *   create-project              Curator-side: create CG + publish manifest
 *
 * Distribution: invoked through the umbrella CLI as
 * `dkg mcp serve <subcommand>` (production path; see
 * `packages/cli/src/cli.ts:1789-1791` for the argv synthesis). The
 * `dkg-mcp` bin remains for direct invocation in monorepo dev
 * checkouts (`pnpm exec dkg-mcp join <invite>`) and for any consumer
 * that installs `@origintrail-official/dkg-mcp` directly.
 */
import { parseArgs } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';

import { resolveCredential, tokenFilePath } from '../config.js';
import { heldBackTokenHelp } from '../auth-diagnostics.js';
import { isThisComputer, mayReceiveFileToken } from '../token-address.js';
import { readTokenFile } from '../../hooks/workspace-token.mjs';
import { DkgClient, DkgHttpError } from '../client.js';
import { fetchManifest } from '../manifest/fetch.js';
import { planInstall, writeInstall, buildReviewMarkdown, commandsIn } from '../manifest/install.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KNOWN_SUBCOMMANDS = new Set(['join', 'status', 'help', '--help', '-h']);

export function isKnownCliSubcommand(s: string): boolean {
  return KNOWN_SUBCOMMANDS.has(s);
}

export async function runCli(argv: string[]): Promise<number> {
  const sub = argv[0];
  switch (sub) {
    case 'join':
      return cmdJoin(argv.slice(1));
    case 'status':
      return cmdStatus(argv.slice(1));
    case 'help':
    case '--help':
    case '-h':
      printUsage();
      return 0;
    default:
      console.error(`unknown subcommand: ${sub}`);
      printUsage();
      return 1;
  }
}

function printUsage(): void {
  process.stdout.write(`dkg-mcp — DKG project onboarding CLI

USAGE
  dkg-mcp join <invite-code>  [options]
  dkg-mcp status              [--project=<id>]
  dkg-mcp help

COMMANDS
  join     Subscribe to a project on the DKG and install its workspace
           files (Cursor MCP wiring, hooks, rule, .dkg/config.yaml, Claude
           Code settings). The files come with this package; the project's
           published manifest decides which of them apply.

  status   Show the current install state of this workspace + which DKG
           projects this node is subscribed to.

JOIN OPTIONS
  --workspace=<path>       Workspace to install into (default: cwd)
  --agent-slug=<slug>      Your agent slug for this machine
                           (e.g. branarakic-laptop2). Will be prompted if
                           not provided.
  --daemon=<url>           Local daemon URL (default: http://localhost:9200,
                           or DKG_API env var)
  --token=<token>          Daemon auth token (default: DKG_TOKEN env)
  --token-file=<rel-path>  Path to auth.token, relative to .dkg/config.yaml
                           (default: ../.devnet/node1/auth.token)
  --yes                    Skip the confirmation prompt
  --dry-run                Print the install plan but don't write anything
  --no-subscribe           Skip the subscribe step (manifest already locally
                           available; useful for re-running install)
  --skip-claude            Don't touch ~/.claude/settings.json (use this if you
                           manage Claude Code wiring per-project some other way,
                           or just want to test without affecting your real
                           Claude Code config)

INVITE CODE FORMAT
  Either:
    just-the-context-graph-id
    "<contextGraphId> @ <multiaddr>"

EXAMPLES
  dkg-mcp join dkg-code-project
  dkg-mcp join "did:dkg:context-graph:my-project @ /dns4/relay.../p2p/Qm..." \\
    --workspace=$HOME/dev/myproject \\
    --agent-slug=alice-laptop1
`);
}

// ── join ───────────────────────────────────────────────────────────

interface JoinOptions {
  workspace: string;
  agentSlug?: string;
  daemonUrl: string;
  token?: string;
  tokenFile: string;
  tokenFileExplicit: boolean;
  yes: boolean;
  dryRun: boolean;
  noSubscribe: boolean;
  skipClaude: boolean;
  inviteCode: string;
}

function parseJoinArgs(args: string[]): JoinOptions {
  const { values, positionals } = parseArgs({
    args,
    options: {
      workspace:    { type: 'string' },
      'agent-slug': { type: 'string' },
      daemon:       { type: 'string' },
      token:        { type: 'string' },
      'token-file': { type: 'string' },
      yes:          { type: 'boolean', default: false },
      'dry-run':    { type: 'boolean', default: false },
      'no-subscribe': { type: 'boolean', default: false },
      'skip-claude': { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  if (positionals.length < 1) {
    throw new Error('join: missing invite code (positional arg). Run `dkg-mcp help` for usage.');
  }
  return {
    inviteCode: positionals.join(' '),
    workspace: path.resolve(values.workspace ?? process.cwd()),
    agentSlug: values['agent-slug'],
    daemonUrl: values.daemon ?? process.env.DKG_API ?? 'http://localhost:9200',
    token: values.token ?? process.env.DKG_TOKEN ?? process.env.DEVNET_TOKEN,
    // Default to the daemon's canonical token location
    // (`~/.dkg/auth.token`) — the one that `dkgd` itself writes. The old
    // `../.devnet/node1/auth.token` default only made sense when joining
    // from inside the monorepo's devnet setup; a normal `dkg-mcp join`
    // on a user workstation would generate a `.dkg/config.yaml` pointing
    // at a file that doesn't exist, so the first MCP/hook calls 401'd
    // until the user noticed and edited the YAML by hand.
    tokenFile: values['token-file'] ?? path.join(os.homedir(), '.dkg', 'auth.token'),
    tokenFileExplicit: values['token-file'] !== undefined,
    yes: values.yes,
    dryRun: values['dry-run'],
    noSubscribe: values['no-subscribe'],
    skipClaude: values['skip-claude'],
  };
}

/** Whether the config.yaml that join writes can use `tokenFile` for its daemon, and whether a token is there already. */
function forWorkspace(tokenFile: string, { workspace, daemonUrl }: JoinOptions): { usable: boolean; saved: boolean } {
  const configPath = path.join(workspace, '.dkg', 'config.yaml');
  const { token, namedApi } = readTokenFile(tokenFilePath(tokenFile, configPath), configPath, daemonUrl);
  const usable = mayReceiveFileToken(daemonUrl, namedApi);
  return { usable, saved: usable && token !== null };
}

/**
 * Name of the file in a workspace's .dkg folder for the token of the node at
 * `api`. It spells out the whole address, so no two nodes share a file. What a
 * file system may refuse or not tell apart, such as `:` or a capital letter, is
 * written as `%` and its code.
 */
function tokenFileNameFor(api: string): string {
  const { protocol, hostname, port, pathname } = new URL(api);
  const scheme = protocol.slice(0, -1);
  const address = `${scheme}-${hostname}-${port || (scheme === 'https' ? 443 : 80)}${pathname.replace(/\/$/, '')}`;
  return `${address.replace(/[^a-z0-9._-]/g, (char) => `%${char.charCodeAt(0).toString(16)}`)}.token`;
}

export interface ParsedInvite {
  contextGraphId: string;
  /** Legacy V9: full multiaddr embedded in the invite. */
  multiaddr: string | null;
  /** V10: bare libp2p peer id; resolved via DHT at dial time. */
  curatorPeerId: string | null;
}

const PEER_ID_RE = /^(?:Qm[1-9A-HJ-NP-Za-km-z]{44}|12D3Koo[1-9A-HJ-NP-Za-km-z]{45,53})$/;

export function parseInviteCode(raw: string): ParsedInvite {
  const trimmed = raw.trim();
  // V9 single-line `<cgId> @ <multiaddr>`.
  const atForm = trimmed.match(/^(.+?)\s*@\s*(\/.+)$/);
  if (atForm) {
    return { contextGraphId: atForm[1].trim(), multiaddr: atForm[2].trim(), curatorPeerId: null };
  }

  // Multi-line forms. Line 1 = cgId; line 2 = multiaddr (legacy) or peer id (V10).
  const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length >= 2) {
    const second = lines.slice(1).join('').replace(/\s+/g, '');
    if (second.startsWith('/')) {
      return { contextGraphId: lines[0], multiaddr: second, curatorPeerId: null };
    }
    if (PEER_ID_RE.test(lines[1])) {
      return { contextGraphId: lines[0], multiaddr: null, curatorPeerId: lines[1] };
    }
    // 2+ lines, but neither parser claims line 2 (or beyond). Codex review
    // on PR #431 (round 2) flagged that the old code silently fell through
    // to `{ contextGraphId: trimmed }` here, so a typo'd peer id like
    // `my-project\n12D3KooBAD` turned into a subscribe attempt for the
    // garbage cgId `"my-project\n12D3KooBAD"`. Fail fast instead — the
    // UI's parseInviteCode now does the same via `hasUnparsedExtra`.
    throw new Error(
      `Invalid invite: line 2 "${lines[1]}" is neither a valid peer ID (12D3Koo…) ` +
      'nor a multiaddr (/ip4/…). Check for typos.',
    );
  }

  return { contextGraphId: trimmed, multiaddr: null, curatorPeerId: null };
}

async function prompt(question: string, defaultValue?: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const suffix = defaultValue ? ` [${defaultValue}]` : '';
    const ans = (await rl.question(`${question}${suffix}: `)).trim();
    return ans || defaultValue || '';
  } finally {
    rl.close();
  }
}

/** The value a hook command line sets for `name`, without its shell quotes. */
function envValue(command: string, name: string): string | undefined {
  const quoted = command.match(new RegExp(`(?:^|\\s)${name}=((?:'[^']*'|\\\\'|[^\\s'])+)`))?.[1];
  return quoted?.replace(/'([^']*)'|\\'/g, (_part, inner?: string) => inner ?? "'");
}

async function cmdJoin(args: string[]): Promise<number> {
  let opts: JoinOptions;
  try {
    opts = parseJoinArgs(args);
  } catch (err) {
    console.error((err as Error).message);
    return 2;
  }

  let invite: ParsedInvite;
  try {
    invite = parseInviteCode(opts.inviteCode);
  } catch (err) {
    console.error(`[join] ${(err as Error).message}`);
    return 2;
  }
  console.log(`[join] context graph: ${invite.contextGraphId}`);
  if (invite.curatorPeerId) console.log(`[join] curator peer id: ${invite.curatorPeerId} (will resolve via DHT)`);
  if (invite.multiaddr) console.log(`[join] curator multiaddr: ${invite.multiaddr} (legacy form, ask curator to regenerate via Share Project)`);

  // ── 1. Sanity-check the daemon ──
  console.log(`[join] checking local daemon at ${opts.daemonUrl}...`);
  // Resolve the bearer token BEFORE the first daemon call so fresh
  // machines don't 401 on the very first `listProjects()`. The config
  // resolver owns the order:
  //
  //   1. --token / DKG_TOKEN / DEVNET_TOKEN, then an explicit --token-file
  //   2. an existing .dkg/config.yaml or DKG_HOME binding
  //   3. automatic: the active node home for this endpoint, then a
  //      token-only home at its local runtime/default port
  //
  // The token file is read here because the generated config.yaml does
  // not exist yet on the first `join`. The install records the file the
  // token came from, so the workspace keeps the credential join used.
  const credential = resolveCredential(opts.workspace, {
    api: opts.daemonUrl,
    token: opts.token,
    tokenFile: opts.tokenFileExplicit ? opts.tokenFile : undefined,
    fallbackTokenFile: opts.tokenFile,
  });
  const effectiveConfig = {
    ...credential.config,
    api: opts.daemonUrl,
    defaultProject: invite.contextGraphId,
  };
  const heldBack = heldBackTokenHelp(effectiveConfig);
  if (heldBack) console.error(`[join] ${heldBack}`);
  const client = new DkgClient({ config: effectiveConfig });

  let daemonAlive = false;
  try {
    await client.listProjects();
    daemonAlive = true;
  } catch (err) {
    if (err instanceof DkgHttpError && err.status === 401) {
      console.error(
        `[join] daemon at ${opts.daemonUrl} requires auth. Pass --token=<token>, ` +
        `or set DKG_TOKEN, or read it from your auth.token file. Run \`./scripts/devnet.sh status\` ` +
        `if you don't have a daemon running yet.`,
      );
      return 1;
    }
    console.error(
      `[join] no daemon reachable at ${opts.daemonUrl}: ${(err as Error).message}\n` +
      `Start one with \`./scripts/devnet.sh start\` (local devnet) or point at an existing daemon ` +
      `with --daemon=<url>.`,
    );
    return 1;
  }
  if (!daemonAlive) {
    console.error('[join] daemon not reachable; aborting.');
    return 1;
  }

  // ── 2a. Dial the curator (V10 peerId via DHT, or legacy multiaddr) ──
  //
  // The /api/context-graph/subscribe route does NOT consume peer-connection
  // hints — it only schedules a catchup job over whatever peers happen to
  // already be connected. So if the joiner has no connection to the curator
  // when we hit subscribe, the catchup can't reach them. Codex review on
  // PR #431 flagged that mcp-dkg was parsing peerId invites and then
  // silently dropping them on the floor here. Wire an explicit /api/connect
  // call before subscribe so the catchup has a fresh edge to the curator
  // by the time it runs.
  //
  // Soft-fail: if the dial fails (DHT slow, curator offline, transient
  // transport), keep going. subscribe + catchup may still succeed via
  // cached / gossipped connections, and the user can re-run join later.
  if (invite.curatorPeerId) {
    console.log(`[join] dialing curator via DHT (peer id ${invite.curatorPeerId})...`);
    try {
      await (client as any).request('POST', '/api/connect', {
        peerId: invite.curatorPeerId,
      });
      console.log('[join]   connected.');
    } catch (err) {
      const msg = (err as Error).message;
      console.warn(`[join]   could not dial curator (continuing): ${msg.slice(0, 200)}`);
    }
  } else if (invite.multiaddr) {
    console.log(`[join] dialing curator via legacy multiaddr...`);
    try {
      await (client as any).request('POST', '/api/connect', {
        multiaddr: invite.multiaddr,
      });
      console.log('[join]   connected.');
    } catch (err) {
      const msg = (err as Error).message;
      console.warn(`[join]   could not dial curator (continuing): ${msg.slice(0, 200)}`);
    }
  }

  // ── 2b. Subscribe (optional — skip with --no-subscribe if already subscribed) ──
  if (!opts.noSubscribe) {
    console.log(`[join] subscribing to ${invite.contextGraphId}...`);
    try {
      // Use the legacy /api/subscribe path; handler is the same as /api/context-graph/subscribe.
      // We call it directly via the client's internal request path; keeping this loose for now
      // since the manifest itself is the source of truth for what to install.
      await (client as any).request('POST', '/api/context-graph/subscribe', {
        contextGraphId: invite.contextGraphId,
      });
      console.log('[join] subscribe call accepted; waiting for catchup...');
      // Short poll for catchup; the manifest may take a few seconds to land.
      await new Promise((r) => setTimeout(r, 2000));
    } catch (err) {
      // Subscription may already exist or be auto-allowed; we don't fail
      // the install just because /subscribe complained — we'll find out
      // when we try to fetch the manifest.
      const msg = (err as Error).message;
      console.warn(`[join] subscribe call returned a warning (continuing): ${msg.slice(0, 200)}`);
    }
  }

  // ── 3. Fetch the manifest ──
  console.log(`[join] fetching project manifest...`);
  let manifest;
  try {
    manifest = await fetchManifest({ client, contextGraphId: invite.contextGraphId });
  } catch (err) {
    console.error(`[join] ${(err as Error).message}`);
    return 1;
  }
  console.log(`[join] manifest fetched: ${manifest.uri}`);
  console.log(`[join]   network: ${manifest.network} | tools: ${manifest.supportedTools.join(', ')}`);

  // ── 4. Resolve agent slug ──
  let agentSlug = opts.agentSlug;
  if (!agentSlug && !opts.yes) {
    const guess = `${os.userInfo().username}-${os.hostname().split('.')[0]}`;
    agentSlug = await prompt('Your agent slug for this machine', guess);
  }
  if (!agentSlug) {
    console.error('[join] agent slug required; pass --agent-slug=<slug> or run interactively.');
    return 1;
  }

  // ── 4b. Resolve cryptographic agent URI ──
  //
  // The UI install path resolves `agentUri` from the daemon's bearer
  // token (DKGAgent.resolveAgentAddress) so every install by the same
  // operator binds to the SAME `urn:dkg:agent:<wallet>`. The CLI used
  // to fall through to the legacy `urn:dkg:agent:<slug>` form, which
  // meant the same person joining via CLI vs. UI showed up as two
  // different agents in the graph and broke attribution / search
  // convergence. Ask the daemon who we are and, if it returns a valid
  // `0x…` wallet address, pass that into the planner. Peer-ID
  // fallbacks (resolveAgentAddress returns the node peer ID when no
  // wallet is configured) are NOT valid agent URIs, so we keep the
  // slug fallback for those setups to preserve the old behaviour
  // rather than mint malformed `urn:dkg:agent:<peerId>` URIs.
  const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
  let agentUri: string | undefined;
  let agentAddress: string | undefined;
  try {
    const identity = (await (client as any).request(
      'GET',
      '/api/agent/identity',
    )) as { agentAddress?: string } | undefined;
    const raw = identity?.agentAddress;
    if (raw && EVM_ADDRESS_RE.test(raw)) {
      agentAddress = raw.toLowerCase();
      agentUri = `urn:dkg:agent:${agentAddress}`;
      console.log(`[join] agent URI: ${agentUri}`);
    } else if (raw) {
      console.warn(
        `[join] daemon returned non-wallet agent identifier "${raw.slice(0, 24)}…"; ` +
          `falling back to slug-based URI. Configure a default wallet on the ` +
          `daemon (or use a token bound to an agent wallet) for wallet-based attribution.`,
      );
    }
  } catch (err) {
    console.warn(
      `[join] /api/agent/identity unavailable; falling back to slug-based URI. ` +
        `Wallet-based attribution will not be wired for this install. (${(err as Error).message.slice(0, 120)})`,
    );
  }

  // ── 5. Plan + show preview ──
  // The generated config.yaml names the daemon beside its token file. For a
  // daemon on another computer it names a file that it can use there (see
  // hooks/workspace-token.mjs), never this computer's default token file.
  const chosenTokenFile = credential.tokenFile
    ?? (opts.tokenFileExplicit || isThisComputer(opts.daemonUrl) ? opts.tokenFile : null);
  let daemonTokenFile = chosenTokenFile;
  if (!daemonTokenFile || !forWorkspace(daemonTokenFile, opts).usable) {
    daemonTokenFile = tokenFileNameFor(opts.daemonUrl);
    const file = path.join(opts.workspace, '.dkg', daemonTokenFile);
    console.log(
      `[join] ${opts.daemonUrl} is on another computer: ` +
      (forWorkspace(daemonTokenFile, opts).saved
        ? `the installed config.yaml uses the token that is already in ${file}. Replace it there if that node's token has changed.`
        : `set DKG_TOKEN to that node's own token, or save it in ${file} and keep the .dkg folder out of version control.`) +
      (chosenTokenFile
        ? ` The installed config.yaml cannot use ${chosenTokenFile}: it needs a file for that node in its own folder, and a link to one elsewhere does not count.` : ''),
    );
  }
  const ctx = {
    manifest,
    workspaceAbsPath: opts.workspace,
    agentSlug,
    ...(agentUri ? { agentUri } : {}),
    ...(agentAddress ? { agentAddress } : {}),
    daemonApiUrl: opts.daemonUrl,
    daemonTokenFile,
    mcpDkgDistAbsPath: path.resolve(HERE, '..', 'index.js'),
    mcpDkgPackageDir: path.resolve(HERE, '..', '..'),
    mcpDkgSrcAbsPath: path.resolve(HERE, '..', '..', 'src', 'index.ts'),
    captureScriptPath: path.resolve(HERE, '..', '..', 'hooks', 'capture-chat.mjs'),
    injectSessionContextScriptPath: path.resolve(HERE, '..', '..', 'hooks', 'inject-session-context.mjs'),
    homedir: os.homedir(),
  };
  const plan = planInstall(ctx);
  // --skip-claude removes the ~/.claude/settings.json target from the plan.
  // Useful for testing without polluting the operator's real Claude Code
  // wiring, and for operators who manage that file by other means.
  if (opts.skipClaude) {
    const before = plan.files.length;
    plan.files = plan.files.filter((f) => f.field !== 'claudeHooksTemplate');
    if (plan.files.length < before) {
      plan.warnings.push('--skip-claude set; ~/.claude/settings.json will not be touched.');
    }
  }
  // If ~/.claude/settings.json already has DKG hooks for a DIFFERENT
  // workspace/agent, say so: they stay, and run beside the new ones.
  const claudeFile = plan.files.find((f) => f.field === 'claudeHooksTemplate');
  if (claudeFile && claudeFile.exists) {
    try {
      const existing = JSON.parse(fs.readFileSync(claudeFile.absPath, 'utf-8'));
      const commands = commandsIn(existing?.hooks);
      const existingWs = commands.map((c) => envValue(c, 'DKG_WORKSPACE')).find((ws) => ws && ws !== opts.workspace);
      if (existingWs) {
        plan.warnings.push(
          `~/.claude/settings.json already has DKG hooks for workspace "${existingWs}". They stay, and the hooks for "${opts.workspace}" are added beside them, so Claude Code runs both. Remove the ones you no longer need, or use --skip-claude to add none.`,
        );
      }
      // Compare against the wallet-derived URI if available (matches
      // what planInstall will actually template in); otherwise fall
      // back to the slug-based form we used historically.
      const plannedAgentUri = agentUri ?? `urn:dkg:agent:${agentSlug}`;
      const existingAgent = commands.map((c) => envValue(c, 'DKG_AGENT_URI')).find((uri) => uri && uri !== plannedAgentUri);
      if (existingAgent) {
        plan.warnings.push(
          `~/.claude/settings.json already has DKG hooks attributed to "${existingAgent}". They stay, and hooks attributed to "${plannedAgentUri}" are added beside them.`,
        );
      }
    } catch {
      /* settings.json corrupt or unreadable; install will fail later anyway */
    }
  }
  const preview = buildReviewMarkdown(manifest, plan);
  console.log('\n' + preview + '\n');

  if (opts.dryRun) {
    console.log('[join] --dry-run set; not writing anything.');
    return 0;
  }

  // ── 6. Confirm + write ──
  if (!opts.yes) {
    const yes = await prompt(`\nApply ${plan.files.length} file write${plan.files.length === 1 ? '' : 's'}? (y/n)`, 'y');
    if (yes.toLowerCase() !== 'y') {
      console.log('[join] aborted by operator.');
      return 0;
    }
  }
  console.log('[join] writing files...');
  let results;
  try {
    results = await writeInstall(plan);
  } catch (err) {
    console.error(`[join] write failed: ${(err as Error).message}`);
    return 1;
  }
  for (const r of results) {
    console.log(`[join]   ${r.action.padEnd(10)} ${r.absPath} (${r.bytesWritten.toLocaleString()} bytes)`);
  }

  console.log(`\n[join] ✔ Installed ${results.length} file${results.length === 1 ? '' : 's'} for project ${invite.contextGraphId}.`);
  // Mirror what planInstall actually templated in — agentUri wins when
  // we successfully resolved a wallet from /api/agent/identity; fall
  // back to the slug-based form only when we had to.
  console.log(`[join]   agent URI: ${agentUri ?? `urn:dkg:agent:${agentSlug}`}`);
  console.log(`[join]   workspace: ${opts.workspace}`);
  console.log(`[join]   next: open Cursor in ${opts.workspace} — your agent is wired and will start capturing turns.`);
  return 0;
}

// ── status ─────────────────────────────────────────────────────────

async function cmdStatus(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      project: { type: 'string' },
      daemon:  { type: 'string' },
      token:   { type: 'string' },
    },
  });
  const { config } = resolveCredential(process.cwd(), {
    api: values.daemon,
    token: values.token ?? process.env.DKG_TOKEN ?? process.env.DEVNET_TOKEN,
  });
  const daemonUrl = config.api;
  const client = new DkgClient({ config });
  const heldBack = heldBackTokenHelp(config);
  if (heldBack) console.error(heldBack);

  console.log(`Daemon:    ${daemonUrl}`);
  let projects;
  try {
    projects = await client.listProjects();
  } catch (err) {
    console.error(`  ✘ unreachable: ${(err as Error).message}`);
    return 1;
  }
  console.log(`  ✔ reachable, ${projects.length} project(s) known\n`);

  console.log('Projects:');
  for (const p of projects) {
    const pinned = config.defaultProject === p.id ? ' ★' : '';
    console.log(`  - ${p.id}${pinned}   ${p.name ?? ''}`);
  }

  console.log('\nWorkspace install state (cwd):');
  const cwd = process.cwd();
  const checks = [
    ['.cursor/mcp.json',                     path.join(cwd, '.cursor', 'mcp.json')],
    ['.cursor/hooks.json',                   path.join(cwd, '.cursor', 'hooks.json')],
    ['.cursor/rules/dkg-annotate.mdc',       path.join(cwd, '.cursor', 'rules', 'dkg-annotate.mdc')],
    ['.dkg/config.yaml',                     path.join(cwd, '.dkg', 'config.yaml')],
  ];
  for (const [label, p] of checks) {
    const exists = fs.existsSync(p);
    console.log(`  ${exists ? '✔' : '✘'} ${label}`);
  }

  return 0;
}
