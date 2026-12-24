import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runManualUpdateWorkflow, type ManualUpdateDependencies } from '../src/commands/update.js';
import type { DkgConfig } from '../src/config.js';
import { loadManualUpdateState, type ManualUpdateState } from '../src/update/manual-update.js';
import type { NpmDistTagsResult } from '../src/update/npm-registry.js';
import { describeSourceUpdateRefusal } from '../src/update/source-update-refusal.js';

const PUBLISHED: NpmDistTagsResult = { status: 'ok', tags: { latest: '10.0.1', mainnet: '10.0.2' } };
const UNREACHABLE: NpmDistTagsResult = {
  status: 'error',
  failure: { kind: 'transport-error', message: 'offline' },
};
const FIRST_LINE = '[dkg update] This node was set up from source, so `dkg update` can\'t update it.';

describe('dkg update on a node it cannot update', () => {
  let home: string;
  let releases: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'dkg-update-refusal-'));
    releases = join(home, '.dkg', 'releases');
    await mkdir(join(releases, 'a'), { recursive: true });
    await symlink('a', join(releases, 'current'));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function writeOldLauncher(): Promise<void> {
    await mkdir(join(home, '.local', 'bin'), { recursive: true });
    await writeFile(
      join(home, '.local', 'bin', 'dkg'),
      '#!/bin/sh\nexec node "$DKG_HOME/releases/current/packages/cli/dist/cli.js" "$@"\n',
    );
  }

  async function update(options: {
    context?: Partial<ManualUpdateState['context']>;
    nodeRole?: 'core' | 'edge';
    root?: string;
    registry?: NpmDistTagsResult;
    check?: boolean;
  } = {}) {
    const loadDistTags = vi.fn(async () => options.registry ?? PUBLISHED);
    const applyUpdate = vi.fn();
    const stderr: string[] = [];
    const deps = {
      loadState: async () => ({
        config: { nodeRole: options.nodeRole } as DkgConfig,
        context: { installMode: 'source', allowPrerelease: false, channel: 'mainnet', ...options.context },
      }),
      describeSourceRefusal: (state: ManualUpdateState) => describeSourceUpdateRefusal(state, {
        repoDir: () => options.root ?? join(releases, 'current'),
        releasesDir: () => releases,
        homeDir: home,
        pathEnv: join(home, 'elsewhere'),
        loadDistTags,
      }),
      applyUpdate,
    } as unknown as ManualUpdateDependencies;

    const outcome = await runManualUpdateWorkflow({ check: options.check }, deps, {
      writeStdout: () => undefined,
      writeStderr: (message) => stderr.push(message),
    });
    expect(outcome).toEqual({ exitCode: 1 });
    expect(applyUpdate).not.toHaveBeenCalled();
    const text = stderr.join('\n');
    const commands = text.split('\n').filter((line) => line.startsWith('  ')).map((line) => line.trim());
    return { text, commands, loadDistTags };
  }

  it('tells an Edge Node from the old install script what to run, with the newest version', async () => {
    await writeOldLauncher();

    const { text, commands } = await update();

    expect(text.split('\n')[0]).toBe(FIRST_LINE);
    expect(commands).toEqual([
      'mv ~/.local/bin/dkg ~/.local/bin/dkg.old',
      'npm install -g @origintrail-official/dkg@10.0.2',
      'hash -r',
      'dkg stop',
      'dkg start',
    ]);
    expect(text).toContain('If a service starts the node');
    expect(text).not.toContain('git pull');
    expect(text).not.toContain('autoUpdate.source');
  });

  it('moves a Core Node on in its release slot as well', async () => {
    const { text, commands } = await update({ nodeRole: 'core', check: true });

    expect(commands).toEqual([
      'npm install -g @origintrail-official/dkg@10.0.2',
      'dkg update 10.0.2',
      'dkg start',
    ]);
    expect(text).toContain('where a Core Node starts from');
    expect(text).not.toContain('service'); // no old launcher here, so nothing moves
  });

  it('gives the same commands without a version when the registry does not answer', async () => {
    const { text, commands } = await update({ nodeRole: 'core', registry: UNREACHABLE });

    expect(text.split('\n')[0]).toBe(FIRST_LINE);
    expect(commands).toEqual([
      'npm install -g @origintrail-official/dkg@<version>',
      'dkg update <version>',
      'dkg start',
    ]);
    expect(text).toContain('The npm registry gave no version');
  });

  it('gives a source checkout only the checkout commands', async () => {
    const checkout = join(home, 'dkg');
    await mkdir(checkout);

    const { text, commands, loadDistTags } = await update({ root: checkout });

    expect(text).toContain('This is a source checkout');
    expect(commands).toEqual(['git pull && pnpm install && pnpm build', 'dkg stop', 'dkg start']);
    expect(text).not.toContain('npm install -g');
    expect(text).not.toContain('autoUpdate.source');
    expect(loadDistTags).not.toHaveBeenCalled();
  });

  it.each([
    ['git', []],
    ['monorepo', ['git pull && pnpm install && pnpm build', 'dkg stop', 'dkg start']],
  ] as const)('speaks only of autoUpdate.source = "%s" when that is set', async (source, expected) => {
    const { text, commands, loadDistTags } = await update({ context: { source } });

    expect(text).toContain(`"${source}"`);
    expect(commands).toEqual(expected);
    expect(text).not.toContain('npm install -g');
    expect(text).not.toContain('set up from source');
    expect(loadDistTags).not.toHaveBeenCalled();
  });

  it('reads autoUpdate.source from the node\'s own config', async () => {
    const state = await loadManualUpdateState({
      loadConfig: async () => ({ autoUpdate: { source: 'git' } }) as DkgConfig,
      loadNetworkConfig: async () => null,
      resolveInstallMode: () => false,
    });

    expect(state.context.source).toBe('git');
  });
});
