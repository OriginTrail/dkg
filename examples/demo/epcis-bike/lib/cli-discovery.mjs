// Which DKG CLI the demo runs: the build in this repository when it works,
// otherwise the `dkg` on PATH. The caller passes the probe (`spawnSync`).

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
export const LOCAL_CLI = join(REPO_ROOT, 'packages/cli/dist/cli.js');

export function detectCli({ probe, exists = existsSync }) {
  // Probe the local build the same way as the global CLI rather than
  // trusting `existsSync` alone. `dist/cli.js` can exist but be stale or
  // partially generated (incremental tsc fails mid-compile, leaving an
  // unrunnable bundle); without this probe the demo hard-fails even when
  // a working global `dkg` is installed. Falling back to the global CLI
  // when the local build can't even print `--help` keeps the demo
  // runnable in that scenario.
  if (exists(LOCAL_CLI)) {
    const localProbe = probe('node', [LOCAL_CLI, 'epcis', '--help'], {
      stdio: 'pipe',
    });
    if (localProbe.status === 0) {
      return { cmd: 'node', baseArgs: [LOCAL_CLI], displayCmd: 'dkg' };
    }
  }
  const globalProbe = probe('dkg', ['epcis', '--help'], { stdio: 'pipe' });
  if (globalProbe.status === 0) {
    return { cmd: 'dkg', baseArgs: [], displayCmd: 'dkg' };
  }
  throw new Error(
    'No CLI with `epcis` subcommand available.\n' +
      `Build the local CLI: \`pnpm -C ${join(REPO_ROOT, 'packages/cli')} build\`.`,
  );
}
