/**
 * Manifest templates with {{placeholder}} substitution.
 *
 * The installer writes these, whatever text a project's manifest holds.
 *
 * The Cursor rule is a file of its own, `templates/dkg-annotate.mdc`: a
 * copy of the repository's `.cursor/rules/dkg-annotate.mdc`, which a test
 * keeps equal. There is no AGENTS.md template.
 *
 * The hook templates and config template ARE here because they're
 * authored solely for distribution (not used as files in the repo
 * itself — the repo's `.cursor/hooks.json` is hand-edited per
 * machine; the manifest distributes a parameterised version).
 *
 * Three substitution forms are available for every placeholder listed
 * below (see schema.ts `substitutePlaceholders` for details):
 *   `{{name}}`       raw — for controlled, known-safe values (paths,
 *                   CG ids, URIs we mint ourselves)
 *   `{{sh:name}}`    POSIX-shell-quoted — use INSIDE shell command
 *                   lines so arbitrary chars can't inject commands
 *   `{{json:name}}`  JSON-string-literal (emits its own surrounding
 *                   quotes, valid in both JSON and YAML) — use for
 *                   free-form values like `agentNickname` that could
 *                   otherwise break the containing config file
 *
 * Substitutable placeholders (see schema.ts MANIFEST_PLACEHOLDERS):
 *   {{agentUri}}            urn:dkg:agent:<lowercase-wallet-address> — cryptographic identity
 *   {{agentNickname}}       human-readable label, e.g. "Brana laptop 1" — use {{json:agentNickname}} in JSON/YAML contexts
 *   {{agentAddress}}        raw lowercase wallet address (0x-prefixed)
 *   {{agentSlug}}           BACK-COMPAT alias for nickname (slug-shaped)
 *   {{contextGraphId}}      CG id
 *   {{daemonApiUrl}}        local daemon API URL
 *   {{daemonTokenFile}}     relative path to auth.token
 *   {{workspaceAbsPath}}    absolute workspace path
 *   {{mcpDkgDistAbsPath}}   absolute path to @origintrail-official/dkg-mcp/dist/index.js
 *                           (what Cursor/Claude run; resolved via Node module
 *                           resolution so npm-global installs work too)
 *   {{mcpDkgPackageDir}}    absolute path to the resolved @origintrail-official/dkg-mcp package
 *   {{mcpDkgSrcAbsPath}}    absolute path to src/index.ts (monorepo checkouts only —
 *                           NOT shipped in the published tarball; kept for
 *                           legacy templates and `tsx`-based dev flows)
 *   {{captureScriptPath}}   absolute path to @origintrail-official/dkg-mcp/hooks/capture-chat.mjs
 *   {{injectSessionContextScriptPath}}
 *                           absolute path to @origintrail-official/dkg-mcp/hooks/inject-session-context.mjs
 *   {{network}}             testnet / mainnet / devnet
 */
import { readFileSync } from 'node:fs';

/** `<workspace>/.cursor/rules/dkg-annotate.mdc` — the rule that ships with this package. */
export function readCursorRuleTemplate(): string {
  return readFileSync(new URL('../../templates/dkg-annotate.mdc', import.meta.url), 'utf-8');
}

/**
 * `<workspace>/.cursor/hooks.json` — wires capture-chat.mjs to all
 * four Cursor session events with the right env vars baked in.
 *
 * Every placeholder that lands inside a shell command line uses the
 * `{{sh:...}}` form so `substitutePlaceholders` POSIX-shell-quotes the
 * value. Unquoted interpolation would let a path containing `$(...)`,
 * backticks, or a space inject arbitrary commands into the hook that
 * runs on every Cursor event. The installer fills in each string of the
 * parsed JSON (`substituteInJson`), so the quoted value stays valid JSON.
 */
export const CURSOR_HOOKS_TEMPLATE = JSON.stringify(
  {
    _comment:
      'Workspace-scoped Cursor hooks for the DKG capture-chat integration. ' +
      'Generated from a project manifest by `dkg-mcp join`. ' +
      'DKG_WORKSPACE pins the hook to this workspace; DKG_API/DKG_AGENT_URI/DKG_TOKEN ' +
      'override what the script would otherwise read from .dkg/config.yaml. ' +
      "All hooks are failClosed:false — the script never blocks the user's chat.",
    version: 1,
    hooks: {
      sessionStart: [
        {
          command:
            'DKG_WORKSPACE={{sh:workspaceAbsPath}} DKG_API={{sh:daemonApiUrl}} DKG_AGENT_URI={{sh:agentUri}} ' +
            'node {{sh:captureScriptPath}} sessionStart',
          failClosed: false,
        },
      ],
      sessionEnd: [
        {
          command:
            'DKG_WORKSPACE={{sh:workspaceAbsPath}} DKG_API={{sh:daemonApiUrl}} DKG_AGENT_URI={{sh:agentUri}} ' +
            'node {{sh:captureScriptPath}} sessionEnd',
          failClosed: false,
        },
      ],
      beforeSubmitPrompt: [
        {
          // capture-chat MUST run first — it stashes the operator's ORIGINAL prompt
          // for later afterAgentResponse capture and persists session state
          // (turnIndex), which inject-session-context reads on the next line.
          command:
            'DKG_WORKSPACE={{sh:workspaceAbsPath}} DKG_API={{sh:daemonApiUrl}} DKG_AGENT_URI={{sh:agentUri}} ' +
            'node {{sh:captureScriptPath}} beforeSubmitPrompt',
          failClosed: false,
        },
        {
          // inject-session-context prepends <dkg-session-context> to the prompt
          // with sessionId + nextTurnIndex + predicted turn URI so the agent
          // can author annotations carrying graph edges back to the chat:Turn
          // capture-chat writes after the response. Restores the V9 forSession
          // linkage that the V10 MCP consolidation (#381) + R3 capture-chat
          // reduction (0e7abdf9) retired.
          command:
            'DKG_WORKSPACE={{sh:workspaceAbsPath}} DKG_AGENT_URI={{sh:agentUri}} ' +
            'node {{sh:injectSessionContextScriptPath}}',
          failClosed: false,
        },
      ],
      afterAgentResponse: [
        {
          command:
            'DKG_WORKSPACE={{sh:workspaceAbsPath}} DKG_API={{sh:daemonApiUrl}} DKG_AGENT_URI={{sh:agentUri}} ' +
            'node {{sh:captureScriptPath}} afterAgentResponse',
          failClosed: false,
        },
      ],
    },
  },
  null,
  2,
);

/**
 * `~/.claude/settings.json` HOOKS BLOCK — installer merges this into
 * the operator's existing settings.json (preserves their permissions
 * and other config). DKG_CAPTURE_TOOL=claude-code makes turns chip
 * correctly in the UI.
 */
export const CLAUDE_HOOKS_TEMPLATE = JSON.stringify(
  {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: 'command',
              command:
                'DKG_WORKSPACE={{sh:workspaceAbsPath}} DKG_CAPTURE_TOOL=claude-code DKG_API={{sh:daemonApiUrl}} ' +
                'DKG_AGENT_URI={{sh:agentUri}} node {{sh:captureScriptPath}} SessionStart',
            },
          ],
        },
      ],
      UserPromptSubmit: [
        {
          hooks: [
            {
              // capture-chat MUST run first — see the matching Cursor hook
              // for the rationale (stash prompt + persist turnIndex).
              type: 'command',
              command:
                'DKG_WORKSPACE={{sh:workspaceAbsPath}} DKG_CAPTURE_TOOL=claude-code DKG_API={{sh:daemonApiUrl}} ' +
                'DKG_AGENT_URI={{sh:agentUri}} node {{sh:captureScriptPath}} UserPromptSubmit',
            },
            {
              // inject-session-context — see the matching Cursor hook for
              // the rationale (restores the V9 forSession linkage that the
              // V10 MCP consolidation retired).
              type: 'command',
              command:
                'DKG_WORKSPACE={{sh:workspaceAbsPath}} DKG_CAPTURE_TOOL=claude-code ' +
                'DKG_AGENT_URI={{sh:agentUri}} node {{sh:injectSessionContextScriptPath}}',
            },
          ],
        },
      ],
      Stop: [
        {
          hooks: [
            {
              type: 'command',
              command:
                'DKG_WORKSPACE={{sh:workspaceAbsPath}} DKG_CAPTURE_TOOL=claude-code DKG_API={{sh:daemonApiUrl}} ' +
                'DKG_AGENT_URI={{sh:agentUri}} node {{sh:captureScriptPath}} Stop',
            },
          ],
        },
      ],
      SessionEnd: [
        {
          hooks: [
            {
              type: 'command',
              command:
                'DKG_WORKSPACE={{sh:workspaceAbsPath}} DKG_CAPTURE_TOOL=claude-code DKG_API={{sh:daemonApiUrl}} ' +
                'DKG_AGENT_URI={{sh:agentUri}} node {{sh:captureScriptPath}} SessionEnd',
            },
          ],
        },
      ],
    },
  },
  null,
  2,
);

/**
 * `<workspace>/.dkg/config.yaml` — the daemon binding config the MCP
 * server reads. The cursor MCP config inherits from this via the env
 * vars in the hooks; same for claude-code.
 */
export const CONFIG_YAML_TEMPLATE = `# .dkg/config.yaml — generated by \`dkg-mcp join\` for project {{json:contextGraphId}}
# on the {{json:network}} network. Edit by hand if you want to override
# anything; this file is gitignored.

contextGraph: {{json:contextGraphId}}
autoShare: true

node:
  api: {{json:daemonApiUrl}}
  tokenFile: {{json:daemonTokenFile}}

agent:
  # Cryptographic identity — derived from this machine's wallet address.
  # Same agent (you on this machine) across every project => the same uri.
  uri: {{json:agentUri}}
  # Human-readable label rendered in UIs / tools. Free-form UTF-8, so
  # we emit it as a JSON scalar (YAML is a superset of JSON) — that's
  # the {{json:…}} placeholder form. Without it, a nickname containing
  # a colon, hash, newline, or double-quote breaks YAML parsing and
  # the daemon refuses to load the workspace binding.
  nickname: {{json:agentNickname}}

capture:
  subGraph: chat
  assertion: chat-log
  privacy: team
  # NOTE: \`tool\` is intentionally NOT pinned here. Each tool's hook
  # script exports \`DKG_CAPTURE_TOOL\` at invocation time (Claude Code
  # hooks export \`claude-code\`, Cursor defaults to \`cursor\` when the
  # env var is absent), so the hook loader can tell which tool just
  # fired even on "both Cursor and Claude installed" setups. Writing
  # \`tool: cursor\` into this shared YAML used to break that because
  # \`.dkg/config.yaml\` beats \`DKG_CAPTURE_TOOL\` in the config loader
  # (see mcp-dkg/src/config.ts) — Claude-only installs would then
  # record every turn as \`cursor\`.
`;

/**
 * `<workspace>/.cursor/mcp.json` — wires the dkg MCP server into
 * Cursor with the right env vars. Installer merges with any existing
 * mcpServers block.
 *
 * We spawn `node <dist>` rather than `pnpm exec tsx <src>` because
 * this template gets installed into arbitrary workspaces — including
 * ones that npm-installed `@origintrail-official/dkg-mcp` from the
 * registry. The published tarball only ships `dist/` (+ hooks,
 * templates, etc.), NOT `src/`, and it isn't guaranteed to be a pnpm
 * workspace with `tsx` available. Pointing at `dist/index.js` makes
 * the generated wiring work both from a monorepo checkout (where the
 * installer built `dist/` before emitting the plan) and from a plain
 * npm install. The monorepo's own checked-in `.cursor/mcp.json` keeps
 * using `pnpm exec tsx src/index.ts` because `dist/` is gitignored
 * there and contributors shouldn't need a prior build just to boot
 * Cursor.
 */
//
// Written as a raw string (not `JSON.stringify({…})`) because we need
// a few free-form values — currently `agentNickname` — to be injected
// via the `{{json:…}}` placeholder form, which emits its OWN
// surrounding quotes. That only works if the placeholder sits
// un-quoted in the template; once `JSON.stringify` has wrapped it in
// `"…"` we'd get doubly-quoted garbage that no JSON parser accepts.
// Everything else interpolated here is controlled by the installer
// (paths, UUIDs, URIs, CG ids) and known safe for raw
// substitution.
export const CURSOR_MCP_JSON_TEMPLATE = `{
  "_comment": "Cursor MCP wiring for a DKG project (its id is DKG_PROJECT below). Generated by \`dkg-mcp join\`. Spawns the pre-built \`@origintrail-official/dkg-mcp\` entry point via \`node\` so it works from both monorepo checkouts and plain npm installs. Env vars override what the server would otherwise read from .dkg/config.yaml.",
  "mcpServers": {
    "dkg": {
      "command": "node",
      "args": [{{json:mcpDkgDistAbsPath}}],
      "_cwd_comment": "Cursor spawns MCP servers from its own CWD (not the workspace), so the dkg MCP can't walk up to find .dkg/config.yaml on its own. Pin cwd to the workspace root so loadConfig() picks up the generated config (and, via it, the auth token file).",
      "cwd": {{json:workspaceAbsPath}},
      "env": {
        "DKG_API": {{json:daemonApiUrl}},
        "DKG_PROJECT": {{json:contextGraphId}},
        "DKG_AGENT_URI": {{json:agentUri}},
        "DKG_AGENT_NICKNAME": {{json:agentNickname}}
      }
    }
  }
}
`;
