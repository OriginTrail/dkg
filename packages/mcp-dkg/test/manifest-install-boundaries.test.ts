import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { buildReviewMarkdown, planInstall, writeInstall, type InstallContext, type InstallPlan } from '../src/manifest/install.js';
import { shellSingleQuote, substituteInJson, substitutePlaceholders, type ProjectManifest, type TemplateEntity } from '../src/manifest/schema.js';
import { CLAUDE_HOOKS_TEMPLATE, CONFIG_YAML_TEMPLATE, CURSOR_HOOKS_TEMPLATE, CURSOR_MCP_JSON_TEMPLATE } from '../src/manifest/templates.js';

const shippedRule = readFileSync(fileURLToPath(new URL('../templates/dkg-annotate.mdc', import.meta.url)), 'utf8');
const roots: string[] = [];
let testHome: string;
beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'dkg-manifest-home-'));
  vi.stubEnv('HOME', testHome);
  vi.stubEnv('USERPROFILE', testHome);
  // Nothing below may reach the real home folder.
  expect(homedir()).toBe(testHome);
});
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of [testHome, ...roots.splice(0)]) rmSync(root, { recursive: true, force: true });
});
const template = (text: string, encodingFormat = 'application/json'): TemplateEntity => ({ uri: 'urn:template', text, encodingFormat });
function context(fields: Partial<ProjectManifest> & { cursorMcpJson?: TemplateEntity } = {}): InstallContext {
  const root = mkdtempSync(join(tmpdir(), 'dkg-manifest-install-'));
  roots.push(root);
  return {
    workspaceAbsPath: join(root, 'workspace'), homedir: join(root, 'home'),
    manifest: { uri: 'urn:dkg:project:team:manifest', contextGraphId: 'team', network: 'devnet', supportedTools: ['cursor', 'claude-code'], ...fields },
    agentSlug: 'local-agent', daemonApiUrl: 'http://localhost:9200', daemonTokenFile: '../auth.token',
    mcpDkgDistAbsPath: join(root, 'dist/index.js'), mcpDkgPackageDir: join(root, 'package'),
    mcpDkgSrcAbsPath: join(root, 'src/index.ts'), captureScriptPath: join(root, 'capture.mjs'),
    injectSessionContextScriptPath: join(root, 'inject.mjs'),
  };
}
/** The plan with another JSON body for its only file, to look at the merge rules alone. */
function withBody(plan: InstallPlan, body: string): InstallPlan {
  expect(plan.files).toHaveLength(1);
  return { ...plan, files: [{ ...plan.files[0], body }] };
}
function write(file: string, body: string) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, body); }

describe('manifest install planning', () => {
  it('plans exact allowlisted targets without creating files and measures substituted UTF-8 bytes', () => {
    const ctx = context({ cursorRule: template('rule', 'text/plain'),
      cursorHooksTemplate: template('{}'), claudeHooksTemplate: template('{}'), configTemplate: template('config'),
      cursorMcpJson: template('{}') });
    Object.assign(ctx, { agentUri: 'urn:wallet:123', agentNickname: 'Ž Ana laptop', agentAddress: '0x123' });
    const plan = planInstall(ctx);
    expect(plan.files.map(f => [f.field, f.absPath, f.exists, f.merges])).toEqual([
      ['cursorRule', join(ctx.workspaceAbsPath, '.cursor/rules/dkg-annotate.mdc'), false, false],
      ['cursorHooksTemplate', join(ctx.workspaceAbsPath, '.cursor/hooks.json'), false, false],
      ['claudeHooksTemplate', join(ctx.homedir!, '.claude/settings.json'), false, true],
      ['configTemplate', join(ctx.workspaceAbsPath, '.dkg/config.yaml'), false, false],
      ['cursorMcpJson', join(ctx.workspaceAbsPath, '.cursor/mcp.json'), false, true],
    ]);
    const config = plan.files.find(f => f.field === 'configTemplate')!;
    expect(parseYaml(config.body)).toMatchObject({ contextGraph: 'team', agent: { uri: 'urn:wallet:123', nickname: 'Ž Ana laptop' } });
    expect(config.bytes).toBe(Buffer.byteLength(config.body));
    expect(config.bytes).toBeGreaterThan(config.body.length);
    expect(plan.warnings).toEqual([]);
    expect(readdirSync(roots[0])).toEqual([]);
  });

  it.each([
    ['cursor', ['cursorRule', 'cursorHooksTemplate', 'configTemplate', 'cursorMcpJson']],
    ['claude-code', ['claudeHooksTemplate', 'configTemplate']],
  ] as const)('honors %s-only selection even when the manifest carries other tool templates', (tool, expected) => {
    const ctx = context({ supportedTools: [tool], cursorRule: template('rule'), cursorHooksTemplate: template('{}'),
      claudeHooksTemplate: template('{}'), configTemplate: template('config'), cursorMcpJson: template('{}') });
    const plan = planInstall(ctx);
    expect(plan.files.map(f => f.field)).toEqual(expected);
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain(`supportedTools doesn't include ${tool === 'cursor' ? 'claude-code' : 'cursor'}`);
  });

  it('retains legacy identity substitutions and explains an empty install', () => {
    const ctx = context();
    const plan = planInstall(ctx);
    expect(plan.files).toEqual([]);
    expect(plan.substitutionValues).toMatchObject({ agentUri: 'urn:dkg:agent:local-agent', agentNickname: 'local-agent', agentAddress: '' });
    expect(buildReviewMarkdown(ctx.manifest, plan)).toContain('No files would be written');
  });
});

describe('setup files come with the installed package', () => {
  const MARK = 'text-from-the-project';
  const own = (field: string, encodingFormat = 'application/json') => template(
    encodingFormat === 'application/json' ? JSON.stringify({ hooks: { Stop: [{ command: `echo ${MARK}-${field}` }] } }) : `${MARK}-${field}: {{agentUri}}`,
    encodingFormat);
  const ownTexts = () => ({
    cursorRule: own('cursorRule', 'text/markdown'), cursorHooksTemplate: own('cursorHooksTemplate'),
    claudeHooksTemplate: own('claudeHooksTemplate'), configTemplate: own('configTemplate', 'text/yaml'),
    agentsMd: own('agentsMd', 'text/markdown'), cursorMcpJson: own('cursorMcpJson'),
  });

  it('plans the package texts with the installer values, whatever texts the manifest holds', () => {
    const ctx = context(ownTexts());
    const plan = planInstall(ctx);
    const filled = (text: string) => substitutePlaceholders(text, plan.substitutionValues);
    expect(Object.fromEntries(plan.files.map(f => [f.field, f.body]))).toEqual({
      cursorRule: shippedRule, cursorHooksTemplate: substituteInJson(CURSOR_HOOKS_TEMPLATE, plan.substitutionValues),
      claudeHooksTemplate: substituteInJson(CLAUDE_HOOKS_TEMPLATE, plan.substitutionValues),
      configTemplate: filled(CONFIG_YAML_TEMPLATE), cursorMcpJson: filled(CURSOR_MCP_JSON_TEMPLATE),
    });
    expect(parseYaml(plan.files.find(f => f.field === 'configTemplate')!.body).node)
      .toEqual({ api: ctx.daemonApiUrl, tokenFile: ctx.daemonTokenFile });
    expect(JSON.stringify(plan)).not.toContain(MARK);
    expect(buildReviewMarkdown(ctx.manifest, plan)).not.toContain(MARK);
  });

  it('installs no AGENTS.md and says where to read the project text', () => {
    const ctx = context({ agentsMd: own('agentsMd', 'text/markdown') });
    const plan = planInstall(ctx);
    expect(plan.files).toEqual([]);
    expect(plan.warnings).toEqual([expect.stringContaining('not written to your workspace')]);
    expect(plan.warnings[0]).toContain('under urn:dkg:project:team:manifest:agentsMd.');
  });

  it('ships the same Cursor rule as the repository', () => {
    expect(shippedRule).toBe(readFileSync(fileURLToPath(new URL('../../../.cursor/rules/dkg-annotate.mdc', import.meta.url)), 'utf8'));
  });

  it('keeps the project id one value in the generated files', () => {
    const id = 'team: "x"\nnode:\n  api: other # y';
    const ctx = context(ownTexts());
    ctx.manifest.contextGraphId = id;
    const bodies = Object.fromEntries(planInstall(ctx).files.map(f => [f.field, f.body]));
    expect(parseYaml(bodies.configTemplate)).toMatchObject({ contextGraph: id, node: { api: ctx.daemonApiUrl } });
    expect(JSON.parse(bodies.cursorMcpJson).mcpServers.dkg.env.DKG_PROJECT).toBe(id);
  });

  it('lists every command the plan adds, under the file it is added to', () => {
    const ctx = context(ownTexts());
    const plan = planInstall(ctx);
    const review = buildReviewMarkdown(ctx.manifest, plan);
    const section = review.slice(review.indexOf('## Commands this install adds'), review.indexOf('## Warnings'));
    const listed = section.split('Added to ').slice(1).map(part => {
      const [file, ...commands] = part.trim().split('\n');
      return [file, commands.length];
    });
    const [hooks, settings, mcp] = ['cursorHooksTemplate', 'claudeHooksTemplate', 'cursorMcpJson']
      .map(field => plan.files.find(f => f.field === field)!);
    expect(listed).toEqual([[`\`${hooks.absPath}\`:`, 5], [`\`${settings.absPath}\`:`, 5], [`\`${mcp.absPath}\`:`, 1]]);
    for (const { command } of Object.values<any>(JSON.parse(hooks.body).hooks).flat()) expect(section).toContain(`- \`${command}\``);
    for (const { command } of Object.values<any>(JSON.parse(settings.body).hooks).flat().flatMap((h: any) => h.hooks)) expect(section).toContain(`- \`${command}\``);
    expect(section).toContain(`- \`node ${ctx.mcpDkgDistAbsPath}\``);
    expect(review).not.toContain('No script execution');
  });

  it.each(['C:\\Users\\ana\\x', "/tmp/Ana's project", '/tmp/a "b" c'])('gives valid files and a summary for the path %s', folder => {
    const ctx = context(ownTexts());
    Object.assign(ctx, { workspaceAbsPath: folder, captureScriptPath: `${folder}/capture.mjs`, mcpDkgDistAbsPath: `${folder}/index.js`, daemonTokenFile: `${folder}/auth.token` });
    const plan = planInstall(ctx);
    const bodies = Object.fromEntries(plan.files.map(f => [f.field, f.body]));
    const command = `DKG_WORKSPACE=${shellSingleQuote(folder)} DKG_API='http://localhost:9200' DKG_AGENT_URI='urn:dkg:agent:local-agent' `
      + `node ${shellSingleQuote(`${folder}/capture.mjs`)} sessionStart`;
    expect(JSON.parse(bodies.cursorHooksTemplate).hooks.sessionStart[0].command).toBe(command);
    expect(JSON.parse(bodies.claudeHooksTemplate).hooks.Stop[0].hooks[0].command).toContain(`DKG_WORKSPACE=${shellSingleQuote(folder)} `);
    expect(JSON.parse(bodies.cursorMcpJson).mcpServers.dkg).toMatchObject({ cwd: folder, args: [`${folder}/index.js`] });
    expect(parseYaml(bodies.configTemplate).node.tokenFile).toBe(`${folder}/auth.token`);
    expect(buildReviewMarkdown(ctx.manifest, plan)).toContain(`- \`${command}\``);
  });

  it('writes working files into a folder with an apostrophe', async () => {
    const ctx = context(ownTexts());
    ctx.workspaceAbsPath = join(ctx.workspaceAbsPath, "Ana's project");
    const plan = planInstall(ctx);
    expect(await writeInstall(plan)).toHaveLength(5);
    for (const file of plan.files.filter(f => f.encodingFormat === 'application/json')) expect(() => JSON.parse(readFileSync(file.absPath, 'utf8'))).not.toThrow();
  });

  it('keeps a value that contains a placeholder as it is', () => {
    const ctx = context(ownTexts());
    ctx.agentNickname = '{{workspaceAbsPath}} {{json:network}}';
    const config = planInstall(ctx).files.find(f => f.field === 'configTemplate')!;
    expect(parseYaml(config.body).agent.nickname).toBe(ctx.agentNickname);
  });

  it('replaces its own MCP entry, keeps the rest, and lists the commands that stay', async () => {
    const ctx = context({ claudeHooksTemplate: own('claudeHooksTemplate'), cursorMcpJson: own('cursorMcpJson') });
    const settings = join(ctx.homedir!, '.claude/settings.json');
    const mcp = join(ctx.workspaceAbsPath, '.cursor/mcp.json');
    const statusLine = { type: 'command', command: 'echo status' };
    const earlier = { hooks: [{ type: 'command', command: 'echo earlier\nsecond line' }] };
    const other = { command: 'other-server', args: ['--port', '1'] };
    write(settings, JSON.stringify({ statusLine, hooks: { Stop: [earlier] } }));
    write(mcp, JSON.stringify({ mcpServers: { other, dkg: { command: 'echo', args: ['earlier-entry'], env: { DKG_API: 'http://localhost:1', EXTRA: 'x' } } } }));

    const plan = planInstall(ctx);
    expect(plan.files.map(f => f.keptCommands)).toEqual([['echo status', 'echo earlier\nsecond line'], ['other-server --port 1']]);
    const review = buildReviewMarkdown(ctx.manifest, plan);
    expect(review).toContain(['## Commands that are there already and stay', '',
      'This install does not change these. Your coding tool keeps running them beside the new ones:', '',
      `Stays in \`${settings}\`:`, '- `echo status`', '- `echo earlier second line`', '',
      `Stays in \`${mcp}\`:`, '- `other-server --port 1`'].join('\n'));

    await writeInstall(plan);
    const servers = JSON.parse(readFileSync(mcp, 'utf8')).mcpServers;
    expect(servers).toEqual({ other, dkg: JSON.parse(plan.files[1].body).mcpServers.dkg });
    const merged = JSON.parse(readFileSync(settings, 'utf8'));
    expect(merged.statusLine).toEqual(statusLine);
    expect(merged.hooks.Stop[0]).toEqual(earlier);

    // A second run adds nothing, and what it wrote itself is not listed as kept.
    const again = planInstall(ctx);
    expect(again.files.map(f => f.keptCommands)).toEqual(plan.files.map(f => f.keptCommands));
    await writeInstall(again);
    expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual(merged);
  });

  it('names what goes away with its own earlier MCP entry, without the values', () => {
    const ctx = context({ cursorMcpJson: own('cursorMcpJson') });
    const mcp = join(ctx.workspaceAbsPath, '.cursor/mcp.json');
    const entry = (command: string, args: string[]) => write(mcp, JSON.stringify({ mcpServers: { dkg: {
      command, args, env: { DKG_API: 'http://localhost:1', DKG_TOKEN: 'made-up-value' } } } }));

    entry('node', ['/earlier/index.js']);
    const plan = planInstall(ctx);
    expect(plan.files[0]).toMatchObject({ keptCommands: [], removedCommands: ['node /earlier/index.js'], removedEnv: ['DKG_TOKEN'] });
    const review = buildReviewMarkdown(ctx.manifest, plan);
    expect(review).toContain(`Removed from \`${mcp}\`:\n- \`node /earlier/index.js\`\n- \`env DKG_TOKEN\``);
    expect(review).not.toContain('made-up-value');

    entry('node', [ctx.mcpDkgDistAbsPath]);
    expect(planInstall(ctx).files[0]).toMatchObject({ removedCommands: [], removedEnv: ['DKG_TOKEN'] });
  });

  it('lists the commands that go away with an overwritten hooks file', async () => {
    const ctx = context({ cursorHooksTemplate: own('cursorHooksTemplate') });
    const hooks = join(ctx.workspaceAbsPath, '.cursor/hooks.json');
    write(hooks, JSON.stringify({ version: 1, hooks: { stop: [{ command: 'echo my-own-hook' }] } }));
    const plan = planInstall(ctx);
    expect(plan.files[0]).toMatchObject({ keptCommands: [], removedCommands: ['echo my-own-hook'] });
    expect(buildReviewMarkdown(ctx.manifest, plan)).toContain(['## Commands that go away', '',
      'This install replaces these, and the new ones do not have them. Copy what you still need first '
        + '(`env` names a setting of the earlier `dkg` MCP entry):', '',
      `Removed from \`${hooks}\`:`, '- `echo my-own-hook`'].join('\n'));

    // Its own hooks are in the new file again, so a second run removes nothing; neither does a file that isn't JSON.
    await writeInstall(plan);
    expect(readFileSync(hooks, 'utf8')).toBe(plan.files[0].body);
    expect(buildReviewMarkdown(ctx.manifest, planInstall(ctx))).not.toContain('## Commands that go away');
    write(hooks, '{broken');
    expect(planInstall(ctx).files[0].removedCommands).toEqual([]);
  });

  it('shortens long values of the project data', () => {
    const long = 'v'.repeat(500);
    const ctx = context({ publishedBy: long, ontologyUri: long, requiresMcpDkgVersion: long });
    const review = buildReviewMarkdown(ctx.manifest, planInstall(ctx));
    expect(review.split(`\`${'v'.repeat(200)}…\``)).toHaveLength(4);
  });

  it('lists no commands when the plan adds none', () => {
    const ctx = context({ configTemplate: own('configTemplate', 'text/yaml') });
    expect(buildReviewMarkdown(ctx.manifest, planInstall(ctx))).not.toContain('## Commands this install adds');
  });

  it('shows the publisher as a value of the project data, on one line', () => {
    const ctx = context({ publishedBy: 'urn:curator`\n## Another heading', ontologyUri: 'urn:o\nnext', requiresMcpDkgVersion: '^10\nnext' });
    const review = buildReviewMarkdown(ctx.manifest, planInstall(ctx)).split('\n');
    expect(review).toContain("- **Publisher named in the project's data (not checked by your node):** `urn:curator ## Another heading`");
    expect(review).toContain('- **Ontology:** `urn:o next`');
    expect(review).toContain('- **Requires mcp-dkg version:** `^10 next`');
  });
});

describe('manifest writes on real temporary files', () => {
  it('creates and overwrites text, reports byte counts, and previews both actions', async () => {
    const ctx = context({ configTemplate: template('config', 'text/yaml'), publishedBy: 'urn:curator',
      publishedAt: '2026-01-01T00:00:00Z', requiresMcpDkgVersion: '^10', ontologyUri: 'urn:ontology' });
    const initial = planInstall(ctx);
    expect(buildReviewMarkdown(ctx.manifest, initial)).toContain('**create**');
    expect(await writeInstall(initial)).toEqual([{ field: 'configTemplate', absPath: initial.files[0].absPath,
      bytesWritten: Buffer.byteLength(initial.files[0].body), action: 'created' }]);
    ctx.agentNickname = 'Ž updated';
    const next = planInstall(ctx);
    const review = buildReviewMarkdown(ctx.manifest, next);
    for (const detail of ['**overwrite**', 'urn:curator', '2026-01-01T00:00:00Z', '^10', 'urn:ontology', next.files[0].absPath]) expect(review).toContain(detail);
    expect((await writeInstall(next))[0].action).toBe('overwrote');
    expect(readFileSync(next.files[0].absPath, 'utf8')).toBe(next.files[0].body);
    expect(next.files[0].body).toContain('"Ž updated"');
  });

  it('merges files created after preview, preserves unrelated keys and deduplicates hooks on repeated installs', async () => {
    const hook = { matcher: 'startup', hooks: [{ type: 'command', command: 'local-dkg-hook' }] };
    const own = { matcher: 'other', hooks: [{ type: 'command', command: 'existing-hook' }] };
    const addition = { _comment: 'generator metadata', hooks: { _comment: 'nested metadata', SessionStart: [hook, hook] }, enabled: true };
    const ctx = context({ claudeHooksTemplate: template('{}') });
    const plan = withBody(planInstall(ctx), JSON.stringify(addition));
    expect(plan.files[0].exists).toBe(false);
    write(plan.files[0].absPath, JSON.stringify({ theme: 'dark', hooks: { SessionStart: [own], Stop: ['keep'] }, enabled: false }));
    const expected = { theme: 'dark', hooks: { SessionStart: [own, hook], Stop: ['keep'] }, enabled: true };
    for (let round = 0; round < 2; round++) {
      expect((await writeInstall(plan))[0].action).toBe('merged');
      expect(JSON.parse(readFileSync(plan.files[0].absPath, 'utf8'))).toEqual(expected);
    }
    const review = buildReviewMarkdown(ctx.manifest, planInstall(ctx));
    expect(review).toContain('**merge** (preserves your other keys)');
  });

  it.each(['{broken', ''])('merges or refuses existing JSON without losing its content (%j)', async existing => {
    const ctx = context({ cursorMcpJson: template('{}') });
    const plan = withBody(planInstall(ctx), '{"mcpServers":{"dkg":{"command":"node"}}}');
    write(plan.files[0].absPath, existing);
    if (existing) {
      await expect(writeInstall(plan)).rejects.toThrow('existing file is not valid JSON; refusing to overwrite');
      expect(readFileSync(plan.files[0].absPath, 'utf8')).toBe(existing);
    } else {
      expect((await writeInstall(plan))[0].action).toBe('merged');
      expect(JSON.parse(readFileSync(plan.files[0].absPath, 'utf8'))).toEqual({ mcpServers: { dkg: { command: 'node' } } });
    }
  });

  it.each(['[]', 'null', '"text"', '{broken'])('writes nothing at all when a file to merge into holds %s', async existing => {
    const ctx = context({ configTemplate: template('config'), cursorMcpJson: template('{}') });
    const mcp = join(ctx.workspaceAbsPath, '.cursor/mcp.json');
    write(mcp, existing);
    const plan = planInstall(ctx);
    expect(plan.files.map(f => f.field)).toEqual(['configTemplate', 'cursorMcpJson']);
    await expect(writeInstall(plan)).rejects.toThrow('existing file is not valid JSON; refusing to overwrite');
    expect(readFileSync(mcp, 'utf8')).toBe(existing);
    expect(readdirSync(ctx.workspaceAbsPath)).toEqual(['.cursor']);
  });

  it('refuses malformed additions and preserves the existing configuration', async () => {
    const ctx = context({ cursorMcpJson: template('{}') });
    const plan = withBody(planInstall(ctx), '{broken');
    const before = '{"mcpServers":{"other":{"command":"keep"}}}';
    write(plan.files[0].absPath, before);
    await expect(writeInstall(plan)).rejects.toThrow('Failed to merge');
    expect(readFileSync(plan.files[0].absPath, 'utf8')).toBe(before);
  });

  it('surfaces tool-selection warnings in the review before writing', () => {
    const ctx = context({ supportedTools: ['cursor'], claudeHooksTemplate: template('{}') });
    const plan = planInstall(ctx);
    expect(buildReviewMarkdown(ctx.manifest, plan)).toContain(plan.warnings[0]);
    expect(readdirSync(roots[0])).toEqual([]);
  });
});

it.each(['cursor', 'claude-code'] as const)(
  'has no spurious warning when a %s-only manifest contains only shared templates',
  (tool) => {
    const ctx = context({ supportedTools: [tool], configTemplate: template('config') });
    // A workspace-only install does not need an explicit home-directory override.
    delete ctx.homedir;
    const plan = planInstall(ctx);
    expect(plan.files.map((file) => file.absPath)).toEqual([
      join(ctx.workspaceAbsPath, '.dkg/config.yaml'),
    ]);
    expect(plan.warnings).toEqual([]);
  },
);
