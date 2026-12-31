/**
 * What `dkg update` says on a node it can't update: one text per way such a node
 * came to be, ending in the commands to run. It changes nothing by itself.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';

import { CLI_NPM_PACKAGE, releasesDir, repoDir } from '../config.js';
import type { ManualUpdateState } from './manual-update.js';
import {
  isPrerelease,
  resolveNpmVersionTarget,
  type ExplicitNpmUpdateTargetDecision,
  type NpmDistTagsLoader,
} from './npm-registry.js';

/** What this run of `dkg update` asked for. */
export type SourceUpdateRequest = {
  /** The node's pre-release setting, or `--allow-prerelease`. */
  allowPrerelease: boolean;
  /** Checks the version the user named, as for an npm node. Absent when none was named. */
  resolveTarget?: () => Promise<ExplicitNpmUpdateTargetDecision>;
};

export type SourceUpdateRefusalDeps = {
  repoDir?: () => string | null;
  releasesDir?: () => string;
  homeDir?: string;
  pathEnv?: string;
  loadDistTags?: NpmDistTagsLoader;
};

const GUIDE = 'Guide: https://github.com/OriginTrail/dkg/blob/main/docs/use-dkg/updates-and-rollback.md';
const BUILD_AND_RESTART = ['git pull && pnpm install && pnpm build', 'dkg stop', 'dkg start'];
// "npm" overrides a network default too, which removing a local setting would not.
const USE_DKG_UPDATE = `\`dkg update\` works on a node installed from npm (npm install -g ${CLI_NPM_PACKAGE}) `
  + 'with autoUpdate.source set to "npm" in config.json.';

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
  request: SourceUpdateRequest,
  deps: SourceUpdateRefusalDeps = {},
): Promise<string> {
  const setIn = config.autoUpdate?.source ? 'in config.json' : 'in the network\'s defaults, not in config.json';
  if (context.source === 'git') {
    return message(
      [
        `[dkg update] This node updates from git (autoUpdate.source is "git" ${setIn}), so \`dkg update\` can't update it.`,
        'Unless auto-update is turned off, the running node follows the configured repository and branch by itself.',
      ],
      [],
      [USE_DKG_UPDATE],
    );
  }
  if (context.source === 'monorepo') {
    return message(
      [
        `[dkg update] autoUpdate.source is "monorepo" ${setIn}, so \`dkg update\` can't update this node.`,
        'To update the source checkout, run these commands from its root:',
      ],
      BUILD_AND_RESTART,
      [USE_DKG_UPDATE],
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

  let version = '<version>';
  if (request.resolveTarget) {
    const decision = await request.resolveTarget();
    if (decision.status !== 'allowed') return `[dkg update] Refusing to update: ${decision.reason}.`;
    version = decision.version;
  } else {
    const newest = await resolveNpmVersionTarget(request.allowPrerelease, context.channel, deps.loadDistTags);
    if (newest.status === 'resolved') version = newest.version;
  }
  // The `dkg update` that npm installs applies the node's own pre-release setting.
  const allow = !context.allowPrerelease && isPrerelease(version) ? ' --allow-prerelease' : '';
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
      ...(core ? [`dkg update ${version}${allow}`] : ['dkg stop']),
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
      ...(version === '<version>'
        ? ['The npm registry gave no version: put the one you want in place of <version>.']
        : []),
    ],
  );
}
