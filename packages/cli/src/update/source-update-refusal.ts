/**
 * What `dkg update` says on a node it can't update: one text per way such a node
 * came to be, ending in the commands to run. It changes nothing by itself.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';

import { CLI_NPM_PACKAGE, releasesDir, repoDir } from '../config.js';
import type { ManualUpdateState } from './manual-update.js';
import { resolveNpmVersionTarget, type NpmDistTagsLoader } from './npm-registry.js';

export type SourceUpdateRefusalDeps = {
  repoDir?: () => string | null;
  releasesDir?: () => string;
  homeDir?: string;
  pathEnv?: string;
  loadDistTags?: NpmDistTagsLoader;
};

const GUIDE = 'Guide: https://github.com/OriginTrail/dkg/blob/main/docs/use-dkg/updates-and-rollback.md';
const BUILD_AND_RESTART = ['git pull && pnpm install && pnpm build', 'dkg stop', 'dkg start'];

/** True when this CLI runs from `releases/a` or `releases/b`, built from source there. */
function runsFromReleaseSlot(root: string | null, releases: string): boolean {
  if (!root) return false;
  try {
    const slot = realpathSync(root);
    return ['a', 'b'].includes(basename(slot)) && dirname(slot) === realpathSync(releases);
  } catch {
    return false;
  }
}

/** The `dkg` script of the old install script. It can come before the npm one on PATH. */
function findOldLauncher(pathEnv: string, homeDir: string): string | null {
  const dirs = [...pathEnv.split(delimiter).filter(Boolean), join(homeDir, '.local', 'bin')];
  for (const dir of dirs) {
    const file = join(dir, 'dkg');
    try {
      if (statSync(file).size < 4096
        && readFileSync(file, 'utf-8').includes('releases/current/packages/cli/dist/cli.js')) {
        return file;
      }
    } catch { /* no dkg in this folder */ }
  }
  return null;
}

function shellPath(file: string, homeDir: string): string {
  const short = file.startsWith(`${homeDir}/`) ? `~${file.slice(homeDir.length)}` : file;
  return /^[\w~./-]+$/.test(short) ? short : `'${file.replace(/'/g, `'"'"'`)}'`;
}

function message(intro: string[], commands: string[], after: string[] = []): string {
  return [
    ...intro,
    '',
    ...(commands.length > 0 ? [...commands.map((command) => `  ${command}`), ''] : []),
    ...after,
    GUIDE,
  ].join('\n');
}

export async function describeSourceUpdateRefusal(
  { config, context }: ManualUpdateState,
  deps: SourceUpdateRefusalDeps = {},
): Promise<string> {
  if (context.source === 'git') {
    return message(
      [
        '[dkg update] This node updates from git (autoUpdate.source is "git"), so `dkg update` can\'t update it.',
        'Unless auto-update is turned off, the running node follows the configured repository and branch by itself.',
      ],
      [],
      ['To update with `dkg update` instead, remove autoUpdate.source from config.json and run it again.'],
    );
  }
  if (context.source === 'monorepo') {
    return message(
      [
        '[dkg update] autoUpdate.source is "monorepo" in config.json, so `dkg update` can\'t update this node.',
        'To update the source checkout, run these commands from its root:',
      ],
      BUILD_AND_RESTART,
      ['To update with `dkg update` instead, remove autoUpdate.source from config.json and run it again.'],
    );
  }
  const releases = (deps.releasesDir ?? releasesDir)();
  if (!runsFromReleaseSlot((deps.repoDir ?? repoDir)(), releases)) {
    return message(
      [
        '[dkg update] This is a source checkout, so `dkg update` can\'t update it.',
        'To update it, run these commands from the repo root:',
      ],
      BUILD_AND_RESTART,
    );
  }

  const target = await resolveNpmVersionTarget(context.allowPrerelease, context.channel, deps.loadDistTags);
  const version = target.status === 'resolved' ? target.version : '<version>';
  const homeDir = deps.homeDir ?? homedir();
  const launcher = findOldLauncher(deps.pathEnv ?? process.env.PATH ?? '', homeDir);
  const aside = launcher ? shellPath(launcher, homeDir) : null;
  const core = config.nodeRole === 'core';
  return message(
    [
      '[dkg update] This node was set up from source, so `dkg update` can\'t update it.',
      'To update it, run these commands:',
    ],
    [
      ...(aside ? [`mv ${aside} ${aside}.old`] : []),
      `npm install -g ${CLI_NPM_PACKAGE}@${version}`,
      ...(aside ? ['hash -r'] : []),
      // A Core Node starts from its release slot, so the new version has to go
      // there too. An Edge Node starts from the npm install itself.
      ...(core ? [`dkg update ${version}`] : ['dkg stop']),
      'dkg start',
    ],
    [
      ...(aside
        ? [
          'The first command sets the old `dkg` launcher aside, so that your shell finds the new one.',
          'If a service starts the node, put the path that `which dkg` then prints into its start command.',
        ]
        : []),
      ...(core ? ['After the install, `dkg update` is the npm version: it puts the new release where a Core Node starts from.'] : []),
      ...(target.status === 'resolved'
        ? []
        : ['The npm registry gave no version: put the one you want in place of <version>.']),
    ],
  );
}
