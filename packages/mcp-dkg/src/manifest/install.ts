/**
 * Manifest-driven workspace installer.
 *
 * Plans + writes the files named by a `dkg:ProjectManifest` into
 * the operator's workspace. Path-locked: only writes to a fixed
 * allowlist of locations (see WORKSPACE_TARGETS in schema.ts).
 *
 * The setup files come with the installed package (templates.ts), with
 * the installer's own values filled in through `{{placeholder}}`
 * substitution. The manifest only decides which files apply: it names
 * them, and lists the tools the project supports. Its texts are not
 * written.
 *
 * The installer is structured as plan → preview → write so the CLI
 * (and the future modal) can show the operator exactly what's about
 * to happen before any disk I/O. The same `planInstall()` output
 * powers `buildReviewMarkdown()` which surfaces the install preview
 * to the operator (CLI today, daemon route for the modal).
 *
 * The install itself runs nothing, but it adds commands that the coding
 * tool runs by itself later: hooks, and the MCP server. The summary
 * lists them. No arbitrary paths. No tokens travel through the
 * manifest. The only configurable destination is `<workspace>` itself;
 * everything else is computed deterministically from it.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  WORKSPACE_TARGETS,
  MANIFEST_PLACEHOLDERS,
  substituteInJson,
  substitutePlaceholders,
  templateUri,
  type ProjectManifest,
  type ManifestPlaceholder,
  type TemplateField,
} from './schema.js';
import {
  CLAUDE_HOOKS_TEMPLATE,
  CONFIG_YAML_TEMPLATE,
  CURSOR_HOOKS_TEMPLATE,
  CURSOR_MCP_JSON_TEMPLATE,
  readCursorRuleTemplate,
} from './templates.js';

// ── Types ──────────────────────────────────────────────────────────

export interface InstallContext {
  /** Manifest the installer is materialising. */
  manifest: ProjectManifest;
  /** Absolute path to operator's workspace (the dir that gets `.cursor/`, `.dkg/`). */
  workspaceAbsPath: string;
  /**
   * Slug-shape of the nickname — kept for back-compat with templates that
   * still reference `{{agentSlug}}`. New templates should prefer
   * `{{agentNickname}}` (free-form) and `{{agentUri}}` (wallet-derived).
   */
  agentSlug: string;
  /**
   * Human-readable label for this agent on this machine, e.g. "Brana laptop 1".
   * Lands as `rdfs:label` / `schema:name` on the agent entity, not used as a URI.
   */
  agentNickname?: string;
  /**
   * Cryptographic agent URI — `urn:dkg:agent:<lowercase-wallet-address>`.
   * If omitted, falls back to `urn:dkg:agent:<agentSlug>` for back-compat
   * with the legacy slug-only flow.
   */
  agentUri?: string;
  /** Raw lowercase wallet address (0x-prefixed). */
  agentAddress?: string;
  /** Local daemon API URL the agent will talk to. */
  daemonApiUrl: string;
  /** Relative path (from `<workspace>/.dkg/config.yaml`) to the daemon's auth.token. */
  daemonTokenFile: string;
  /**
   * Absolute path to `packages/mcp-dkg/dist/index.js` (or the
   * installed `@origintrail-official/dkg-mcp/dist/index.js` when the
   * operator is coming through an npm install). The generated
   * `.cursor/mcp.json` template spawns `node <this>` because `dist/`
   * is the only shipped runtime surface — the published tarball
   * omits `src/`, so a `pnpm exec tsx {{mcpDkgSrcAbsPath}}` template
   * would point at a missing file on any workspace that installed
   * the package from the registry.
   */
  mcpDkgDistAbsPath: string;
  /**
   * Absolute path to the `packages/mcp-dkg` directory on THIS machine.
   * `pnpm --dir <this>` uses it to resolve the package-local `tsx`
   * devDependency when spawning the MCP server.
   */
  mcpDkgPackageDir: string;
  /**
   * Absolute path to `packages/mcp-dkg/src/index.ts`. Handed to `tsx`
   * as an absolute path so the spawn works regardless of Cursor's CWD.
   */
  mcpDkgSrcAbsPath: string;
  /** Absolute path to the capture-chat.mjs hook script. */
  captureScriptPath: string;
  /** Absolute path to the inject-session-context.mjs hook script. */
  injectSessionContextScriptPath: string;
  /** Override $HOME for tests; defaults to os.homedir(). */
  homedir?: string;
}

export interface PlannedFile {
  /** Slug from the manifest (cursorRule, cursorHooksTemplate, etc.) — also the predicate name. */
  field: TemplateField | 'cursorMcpJson';
  /** Absolute resolved path the installer will write. */
  absPath: string;
  /** True if the target file already exists on disk. */
  exists: boolean;
  /** True if the operation merges JSON into existing content vs full overwrite. */
  merges: boolean;
  /** Bytes that will be written (post-substitution). */
  bytes: number;
  /** The post-substitution body, ready to write. */
  body: string;
  /** Commands the file holds already and keeps after the merge. */
  keptCommands: string[];
  /** Commands the file holds now and loses: all others of an overwritten file, or our own earlier MCP entry's. */
  removedCommands: string[];
  /** Names of the `env` settings that go away with our own earlier MCP entry. */
  removedEnv: string[];
  /** Encoding format of the package's template (text/markdown, application/json, text/yaml). */
  encodingFormat: string;
}

export interface InstallPlan {
  files: PlannedFile[];
  /** Substitution values that were applied. Surfaced for review. */
  substitutionValues: Partial<Record<ManifestPlaceholder, string>>;
  /** Things in the manifest the installer chose to skip with reason. */
  warnings: string[];
}

// ── Workspace-target resolution ────────────────────────────────────

/**
 * Resolve a `<workspace>/...` or `<homedir>/...` template path to an
 * absolute path on disk. Path-lock: only paths starting with these
 * two prefixes are allowed; anything else returns null (installer
 * skips with a warning).
 */
function resolveTargetPath(
  template: string,
  ctx: Pick<InstallContext, 'workspaceAbsPath' | 'homedir'>,
): string | null {
  const home = ctx.homedir ?? os.homedir();
  if (template.startsWith('<workspace>/')) {
    return path.resolve(ctx.workspaceAbsPath, template.slice('<workspace>/'.length));
  }
  if (template.startsWith('<homedir>/')) {
    return path.resolve(home, template.slice('<homedir>/'.length));
  }
  return null;
}

/** Build the substitution-value map from the install context. */
function buildSubstitutionValues(
  ctx: InstallContext,
): Partial<Record<ManifestPlaceholder, string>> {
  // Wallet-derived URI when present (the canonical Phase 8 form);
  // fall back to slug-derived for callers that haven't migrated yet.
  const agentUri = ctx.agentUri ?? `urn:dkg:agent:${ctx.agentSlug}`;
  const agentNickname = ctx.agentNickname ?? ctx.agentSlug;
  const agentAddress = ctx.agentAddress ?? '';
  return {
    agentUri,
    agentNickname,
    agentAddress,
    agentSlug: ctx.agentSlug,
    contextGraphId: ctx.manifest.contextGraphId,
    daemonApiUrl: ctx.daemonApiUrl,
    daemonTokenFile: ctx.daemonTokenFile,
    workspaceAbsPath: ctx.workspaceAbsPath,
    mcpDkgDistAbsPath: ctx.mcpDkgDistAbsPath,
    mcpDkgPackageDir: ctx.mcpDkgPackageDir,
    mcpDkgSrcAbsPath: ctx.mcpDkgSrcAbsPath,
    captureScriptPath: ctx.captureScriptPath,
    injectSessionContextScriptPath: ctx.injectSessionContextScriptPath,
    network: ctx.manifest.network,
  };
}

// ── Plan ───────────────────────────────────────────────────────────

/**
 * Produce a non-side-effecting install plan from a manifest +
 * context. No disk writes. Caller can show this to the operator,
 * persist for audit, or hand off to write().
 */
export function planInstall(ctx: InstallContext): InstallPlan {
  const subValues = buildSubstitutionValues(ctx);
  const files: PlannedFile[] = [];
  const warnings: string[] = [];
  const m = ctx.manifest;

  // Each file the package ships a template for, and whether the manifest
  // names it. Only that is taken from the manifest: the text is ours.
  const candidates: Array<{
    field: PlannedFile['field'];
    named: boolean;
    text: () => string;
    /** How the installer's values are filled in; `substitutePlaceholders` unless given. */
    fill?: typeof substitutePlaceholders;
    encodingFormat: string;
    target: string;
    merges: boolean;
  }> = [
    { field: 'cursorRule', named: !!m.cursorRule, text: readCursorRuleTemplate,
      encodingFormat: 'text/markdown', target: WORKSPACE_TARGETS.cursorRule, merges: false },
    { field: 'cursorHooksTemplate', named: !!m.cursorHooksTemplate, text: () => CURSOR_HOOKS_TEMPLATE, fill: substituteInJson,
      encodingFormat: 'application/json', target: WORKSPACE_TARGETS.cursorHooksTemplate, merges: false },
    { field: 'claudeHooksTemplate', named: !!m.claudeHooksTemplate, text: () => CLAUDE_HOOKS_TEMPLATE, fill: substituteInJson,
      encodingFormat: 'application/json', target: WORKSPACE_TARGETS.claudeHooksTemplate, merges: true },
    { field: 'configTemplate', named: !!m.configTemplate, text: () => CONFIG_YAML_TEMPLATE,
      encodingFormat: 'text/yaml', target: WORKSPACE_TARGETS.configTemplate, merges: false },
    // The side-band entity that fetchManifest puts beside the validated fields.
    { field: 'cursorMcpJson', named: !!(m as any).cursorMcpJson, text: () => CURSOR_MCP_JSON_TEMPLATE,
      encodingFormat: 'application/json', target: '<workspace>/.cursor/mcp.json', merges: true },
  ];

  for (const c of candidates) {
    if (!c.named) {
      // Manifest didn't name this file — operator opted out (or
      // project doesn't support that tool). Silent skip.
      continue;
    }
    const absPath = resolveTargetPath(c.target, ctx);
    if (!absPath) {
      warnings.push(
        `Skipping ${c.field}: target "${c.target}" is outside the path-locked allowlist (workspace + homedir).`,
      );
      continue;
    }
    const body = (c.fill ?? substitutePlaceholders)(c.text(), subValues);
    const present = c.encodingFormat === 'application/json' ? compareCommands(absPath, body) : { others: [], ownBefore: [], ownEnv: [] };
    files.push({
      field: c.field,
      absPath,
      exists: fs.existsSync(absPath),
      merges: c.merges,
      bytes: Buffer.byteLength(body, 'utf-8'),
      body,
      keptCommands: c.merges ? present.others : [],
      removedCommands: c.merges ? present.ownBefore : present.others,
      removedEnv: present.ownEnv,
      encodingFormat: c.encodingFormat,
    });
  }

  // The package ships no AGENTS.md, so there is none to install.
  if (m.agentsMd) {
    warnings.push(
      `This project has its own AGENTS.md text. It is not written to your workspace; ` +
      `you can read it in the project's "meta" sub-graph, under ${templateUri(m.contextGraphId, 'agentsMd')}.`,
    );
  }

  // Skip claude hooks if claude-code isn't a supported tool.
  if (!m.supportedTools.includes('claude-code')) {
    const idx = files.findIndex((f) => f.field === 'claudeHooksTemplate');
    if (idx >= 0) {
      warnings.push(
        `Manifest declared a claudeHooksTemplate but supportedTools doesn't include claude-code; skipping ~/.claude/settings.json wiring.`,
      );
      files.splice(idx, 1);
    }
  }

  // Symmetric gating for Cursor templates. Without this, selecting
  // `tools=['claude-code']` still writes `.cursor/rules`,
  // `.cursor/hooks.json`, and `.cursor/mcp.json`, which contradicts
  // the operator's tool choice and can clobber existing Cursor wiring
  // unexpectedly.
  if (!m.supportedTools.includes('cursor')) {
    const cursorFields = new Set<PlannedFile['field']>([
      'cursorRule',
      'cursorHooksTemplate',
      'cursorMcpJson',
    ]);
    const removed = files.filter((f) => cursorFields.has(f.field));
    if (removed.length > 0) {
      warnings.push(
        `Manifest declared Cursor templates (${removed
          .map((f) => f.field)
          .join(', ')}) but supportedTools doesn't include cursor; skipping .cursor/* wiring.`,
      );
      for (const f of removed) {
        const idx = files.indexOf(f);
        if (idx >= 0) files.splice(idx, 1);
      }
    }
  }

  return { files, substitutionValues: subValues, warnings };
}

// ── JSON merge for cursor mcp.json + claude settings.json ──────────

/**
 * Merge a small additions object into an existing JSON file body.
 *
 * Top-level: object keys present only in `addition` are added; object
 * keys present in both are deep-merged via `mergeNode` so we don't
 * clobber the operator's existing entries.
 *
 * Nested merge rules (`mergeNode`):
 *  - both arrays         → concat with structural-equality dedupe
 *                          (critical for `claude/settings.json.hooks.<Event>`
 *                          which is `[{ matcher, hooks: [...] }, ...]` — a
 *                          plain replace would silently delete the
 *                          operator's other hooks for the same event)
 *  - both plain objects  → recurse (so e.g. `mcpServers` keeps existing
 *                          server entries while adding our own)
 *  - mismatched / scalar → addition wins (matches the previous behaviour)
 *
 * `_comment` keys in `addition` are skipped so generator metadata never
 * lands in the operator's file.
 *
 * `mcpServers.dkg` is our own entry: it is replaced as a whole.
 */
function jsonMerge(existingBody: string, addition: object): string {
  const existing = existingBody.trim() ? parseJson(() => existingBody) : {};
  if (!isPlainObject(existing)) {
    // Not valid JSON, or not an object to merge into; refuse to clobber it.
    throw new Error('existing file is not valid JSON; refusing to overwrite. Move it aside and re-run install.');
  }
  dropOwnMcpEntry(existing, addition);
  for (const [key, value] of Object.entries(addition)) {
    if (key === '_comment') continue; // skip metadata keys when merging
    existing[key] = mergeNode(existing[key], value);
  }
  return JSON.stringify(existing, null, 2);
}

/** Take our own MCP entry out of `existing` when `addition` brings a new one. */
function dropOwnMcpEntry(existing: any, addition: any): void {
  if (addition?.mcpServers?.dkg && isPlainObject(existing?.mcpServers)) delete existing.mcpServers.dkg;
}

/** Every command in a parsed settings file: hook command lines, and MCP servers' commands with their arguments. */
export function commandsIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(commandsIn);
  if (!isPlainObject(value)) return [];
  const args = Array.isArray(value.args) ? value.args : [];
  const own = typeof value.command === 'string' ? [[value.command, ...args].join(' ')] : [];
  return [...own, ...Object.values(value).flatMap(commandsIn)];
}

/** The JSON value `read` gives, or undefined when it can't be read or is not JSON. */
function parseJson(read: () => string): any {
  try {
    return JSON.parse(read());
  } catch {
    return undefined;
  }
}

/**
 * What the file at `absPath` holds and `body` doesn't: the commands outside our
 * own MCP entry (a merge keeps them, an overwrite drops them), and the command
 * and `env` names of our own earlier entry, which is replaced.
 */
function compareCommands(absPath: string, body: string): { others: string[]; ownBefore: string[]; ownEnv: string[] } {
  const addition = JSON.parse(body);
  // No such file, or not JSON: it holds no commands that a tool runs.
  const existing = parseJson(() => fs.readFileSync(absPath, 'utf-8'));
  const added = new Set(commandsIn(addition));
  const missing = (value: unknown) => commandsIn(value).filter((command) => !added.has(command));
  const own = addition.mcpServers?.dkg;
  const before = own && existing?.mcpServers?.dkg;
  dropOwnMcpEntry(existing, addition);
  return {
    others: missing(existing),
    ownBefore: missing(before),
    ownEnv: isPlainObject(before?.env) ? Object.keys(before.env).filter((name) => !(name in own.env)) : [],
  };
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return typeof v === 'object' && v != null && !Array.isArray(v);
}

function mergeNode(existing: any, addition: any): any {
  if (Array.isArray(existing) && Array.isArray(addition)) {
    // Concat + structural-equality dedupe. Order: existing first, then
    // any additions that aren't already present. JSON-stringify keeps
    // dedupe deterministic and insensitive to surface formatting.
    const seen = new Set(existing.map((e) => JSON.stringify(e)));
    const merged = [...existing];
    for (const item of addition) {
      const key = JSON.stringify(item);
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    }
    return merged;
  }
  if (isPlainObject(existing) && isPlainObject(addition)) {
    const out: Record<string, any> = { ...existing };
    for (const [k, v] of Object.entries(addition)) {
      if (k === '_comment') continue;
      out[k] = mergeNode(out[k], v);
    }
    return out;
  }
  return addition;
}

// ── Write ──────────────────────────────────────────────────────────

export interface WriteResult {
  field: PlannedFile['field'];
  absPath: string;
  bytesWritten: number;
  action: 'created' | 'overwrote' | 'merged';
}

/**
 * Apply an install plan to disk. Creates parent directories as needed.
 * JSON merges respect existing keys outside the manifest's contribution.
 * Every merge is worked out before the first file is written, so a file
 * that can't be merged leaves all of them as they are.
 */
export async function writeInstall(plan: InstallPlan): Promise<WriteResult[]> {
  const writes = plan.files.map((f) => {
    // Re-check existence at write time. `f.exists` was captured during
    // the plan phase — if the target was created between preview and
    // install (e.g. another tool wrote `~/.claude/settings.json` in
    // parallel), branching on the stale flag would clobber a file that
    // should have been merged.
    const existsNow = fs.existsSync(f.absPath);
    let action: WriteResult['action'];
    let toWrite = f.body;
    if (f.merges && existsNow) {
      const existing = fs.readFileSync(f.absPath, 'utf-8');
      try {
        const addition = JSON.parse(f.body);
        toWrite = jsonMerge(existing, addition);
        action = 'merged';
      } catch (err) {
        throw new Error(
          `Failed to merge ${f.absPath}: ${(err as Error).message}. ` +
          `Either fix the existing file by hand, or move it aside and re-run.`,
        );
      }
    } else {
      action = existsNow ? 'overwrote' : 'created';
    }
    return { field: f.field, absPath: f.absPath, toWrite, action };
  });
  return writes.map(({ field, absPath, toWrite, action }) => {
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, toWrite, 'utf-8');
    return { field, absPath, bytesWritten: Buffer.byteLength(toWrite, 'utf-8'), action };
  });
}

// ── Review summary (shared between CLI + MCP review tool) ──────────

/** The commands a planned file adds. Only the JSON files hold commands. */
function plannedCommands(file: PlannedFile): string[] {
  return file.encodingFormat === 'application/json' ? commandsIn(JSON.parse(file.body)) : [];
}

/** `text` on one line: line breaks and other control characters become a space. */
function oneLine(text: string): string {
  return text.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ');
}

const MAX_VALUE_LENGTH = 200;

/** A value from the project's data as plain text: one line, no backticks, at most 200 characters. */
export function plainValue(value: string): string {
  const text = oneLine(value.replace(/`/g, '\n'));
  return text.length > MAX_VALUE_LENGTH ? `${text.slice(0, MAX_VALUE_LENGTH)}…` : text;
}

/** One list of commands per file, under the file's name. */
function commandLists(intro: string, files: Array<{ absPath: string; commands: string[] }>): string[] {
  return files.filter((f) => f.commands.length > 0).flatMap((f) => [
    '', `${intro} \`${f.absPath}\`:`, ...f.commands.map((command) => `- \`${oneLine(command)}\``),
  ]);
}

/**
 * Build a markdown summary of an install plan suitable for showing
 * to a human operator (CLI preview today, daemon-route preview for
 * the future install modal).
 */
export function buildReviewMarkdown(
  manifest: ProjectManifest,
  plan: InstallPlan,
): string {
  const lines: string[] = [];
  lines.push(`# Manifest review for \`${manifest.contextGraphId}\``);
  lines.push('');
  lines.push(`- **Manifest URI:** \`${manifest.uri}\``);
  if (manifest.publishedBy) {
    lines.push(`- **Publisher named in the project's data (not checked by your node):** \`${plainValue(manifest.publishedBy)}\``);
  }
  if (manifest.publishedAt) lines.push(`- **Published at:** ${manifest.publishedAt}`);
  lines.push(`- **Network:** \`${manifest.network}\``);
  lines.push(`- **Tools supported:** ${manifest.supportedTools.map((t) => `\`${t}\``).join(', ')}`);
  if (manifest.requiresMcpDkgVersion) {
    lines.push(`- **Requires mcp-dkg version:** \`${plainValue(manifest.requiresMcpDkgVersion)}\``);
  }
  if (manifest.ontologyUri) lines.push(`- **Ontology:** \`${plainValue(manifest.ontologyUri)}\``);
  lines.push('');
  lines.push('## Files this install will write');
  lines.push('');
  if (!plan.files.length) {
    lines.push('_No files would be written — the manifest names no files that this package can install._');
  } else {
    lines.push('| Field | Target | Action | Size |');
    lines.push('| --- | --- | --- | --- |');
    for (const f of plan.files) {
      const action = f.merges
        ? f.exists ? '**merge** (preserves your other keys)' : '**create**'
        : f.exists ? '**overwrite**' : '**create**';
      const size = `${f.bytes.toLocaleString()} bytes`;
      lines.push(`| \`${f.field}\` | \`${f.absPath}\` | ${action} | ${size} |`);
    }
  }
  const added = commandLists('Added to', plan.files.map((f) => ({ absPath: f.absPath, commands: plannedCommands(f) })));
  if (added.length) {
    lines.push('', '## Commands this install adds', '', 'Your coding tool runs these by itself once the files are written:', ...added);
  }
  const kept = commandLists('Stays in', plan.files.map((f) => ({ absPath: f.absPath, commands: f.keptCommands })));
  if (kept.length) {
    lines.push('', '## Commands that are there already and stay', '',
      'This install does not change these. Your coding tool keeps running them beside the new ones:', ...kept);
  }
  const removed = commandLists('Removed from', plan.files.map((f) => ({
    absPath: f.absPath,
    commands: [...f.removedCommands, ...f.removedEnv.map((name) => `env ${name}`)],
  })));
  if (removed.length) {
    lines.push('', '## Commands that go away', '',
      'This install replaces these, and the new ones do not have them. Copy what you still need first ' +
      '(`env` names a setting of the earlier `dkg` MCP entry):', ...removed);
  }
  if (plan.warnings.length) {
    lines.push('');
    lines.push('## Warnings');
    lines.push('');
    for (const w of plan.warnings) lines.push(`- ${w}`);
  }
  lines.push('');
  lines.push('## Substitutions applied');
  lines.push('');
  for (const ph of MANIFEST_PLACEHOLDERS) {
    const v = plan.substitutionValues[ph];
    if (v) lines.push(`- \`{{${ph}}}\` → \`${v}\``);
  }
  lines.push('');
  lines.push('## What this install does and does not do');
  lines.push('');
  lines.push('- **Fixed locations.** Only writes inside `<workspace>/.cursor/`, `<workspace>/.dkg/` and to `~/.claude/settings.json`.');
  lines.push('- **Your own settings stay.** In `~/.claude/settings.json` and `.cursor/mcp.json` only the `dkg` MCP entry is replaced; everything else is kept.');
  lines.push('- **The files come with your installed `@origintrail-official/dkg-mcp` package.** The project only decides which of them apply; none of its own texts are written.');
  lines.push('- **The install itself runs nothing.** Your coding tool runs the commands listed above later, from the installed package.');
  lines.push('- **No tokens in the files.** The daemon auth token is named by its file path only.');
  return lines.join('\n');
}
