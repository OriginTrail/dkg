import { Command } from 'commander';

import { resolveExplicitNpmUpdateTarget } from '../update/npm-registry.js';
import {
  checkForNpmVersionUpdate,
  type NpmVersionStatus,
} from '../update/npm-version.js';
import {
  applyManualUpdate,
  loadManualUpdateState,
  runDefaultUpdatePreflight,
  type LoadedManualUpdateConfig,
  type ManualUpdateInstallResult,
  type ManualUpdatePreflightResult,
  type ManualUpdateState,
} from '../update/manual-update.js';
import {
  describeSourceUpdateRefusal,
  type SourceUpdateRequest,
} from '../update/source-update-refusal.js';

type ManualUpdateWorkflowOptions = {
  versionOrRef?: string;
  check?: boolean;
  allowPrerelease?: boolean;
};

type ManualUpdateReporter = {
  writeStdout: (message: string) => void;
  writeStderr: (message: string) => void;
};

type ManualUpdateWorkflowOutcome = {
  exitCode: 0 | 1 | 2;
};

const SILENT_REPORTER: ManualUpdateReporter = {
  writeStdout: () => undefined,
  writeStderr: () => undefined,
};

/** One flat workflow boundary composed from focused production operations. */
export type ManualUpdateDependencies = {
  loadState: () => Promise<ManualUpdateState>;
  resolveExplicitTarget: typeof resolveExplicitNpmUpdateTarget;
  checkForUpdate: typeof checkForNpmVersionUpdate;
  runPreflight: (config: LoadedManualUpdateConfig) => Promise<ManualUpdatePreflightResult>;
  applyUpdate: (
    config: LoadedManualUpdateConfig,
    version: string,
    log: (message: string) => void,
  ) => Promise<ManualUpdateInstallResult>;
  describeSourceRefusal: (state: ManualUpdateState, request: SourceUpdateRequest) => Promise<string>;
};

function createDefaultManualUpdateDependencies(): ManualUpdateDependencies {
  return {
    loadState: () => loadManualUpdateState(),
    resolveExplicitTarget: resolveExplicitNpmUpdateTarget,
    checkForUpdate: checkForNpmVersionUpdate,
    runPreflight: runDefaultUpdatePreflight,
    applyUpdate: applyManualUpdate,
    describeSourceRefusal: describeSourceUpdateRefusal,
  };
}

function consumeAutomaticCheck(
  check: NpmVersionStatus,
  checkOnly: boolean,
  reporter: ManualUpdateReporter,
): { status: 'target'; version: string } | { status: 'complete'; exitCode: 0 | 1 } {
  switch (check.status) {
    case 'available':
      if (checkOnly) {
        reporter.writeStdout(`Update available: ${check.version}`);
        return { status: 'complete', exitCode: 0 };
      }
      return { status: 'target', version: check.version };
    case 'no-target':
      reporter.writeStdout(`No acceptable target for channel "${check.channel}" (tag unpublished, or a pre-release rejected by allowPrerelease=false) — nothing to update to.`);
      return { status: 'complete', exitCode: 0 };
    case 'up-to-date':
      reporter.writeStdout(checkOnly ? 'No updates available.' : 'No update needed — already on latest.');
      return { status: 'complete', exitCode: 0 };
    case 'error':
      reporter.writeStderr('Update check failed. See logs above for details.');
      return { status: 'complete', exitCode: 1 };
    default: {
      const exhaustive: never = check;
      return exhaustive;
    }
  }
}

/** `v1.2.3` and `refs/tags/v1.2.3` both name `1.2.3`. */
function requestedTarget(versionOrRef: string | undefined): string | null {
  return versionOrRef?.replace(/^refs\/tags\/v?/, '').replace(/^v/, '') || null;
}

export async function runManualUpdateWorkflow(
  options: ManualUpdateWorkflowOptions,
  deps: ManualUpdateDependencies = createDefaultManualUpdateDependencies(),
  reporter: ManualUpdateReporter = SILENT_REPORTER,
): Promise<ManualUpdateWorkflowOutcome> {
  const log = (message: string) => reporter.writeStdout(message);
  const error = (message: string) => reporter.writeStderr(message);
  const state = await deps.loadState();
  const { config, context: updateContext } = state;
  const standalone = updateContext.installMode === 'npm';
  const allowPre = options.allowPrerelease === true
    ? true
    : updateContext.allowPrerelease;

  if (standalone) {
    if (options.check) {
      log('Checking NPM registry for updates...');
      const check = await deps.checkForUpdate(
        log,
        allowPre,
        updateContext.channel,
      );
      const consumed = consumeAutomaticCheck(check, true, reporter);
      return { exitCode: consumed.status === 'complete' ? consumed.exitCode : 0 };
    }

    const preflight = await deps.runPreflight(config);
    for (const warning of preflight.status === 'ok' ? preflight.warnings ?? [] : []) {
      error(warning);
    }
    if (preflight.status === 'blocked') {
      error('\n[dkg update] Pre-flight checks failed; refusing to apply update.\n');
      for (const finding of preflight.findings) {
        error(`  • [${finding.check}] ${finding.message}`);
        if (finding.advisory) error(`      → ${finding.advisory}`);
      }
      error('\nRun `dkg doctor --json` for the full diagnostic report.\n');
      return { exitCode: 2 };
    }

    let version = requestedTarget(options.versionOrRef);
    if (version) {
      const gate = await deps.resolveExplicitTarget(version, allowPre);
      if (gate.status !== 'allowed') {
        error(`[dkg update] Refusing to update: ${gate.reason}.`);
        return { exitCode: 1 };
      }
      version = gate.version;
    }
    if (!version) {
      log('Checking NPM registry for updates...');
      const check = await deps.checkForUpdate(
        log,
        allowPre,
        updateContext.channel,
      );
      const consumed = consumeAutomaticCheck(check, false, reporter);
      if (consumed.status === 'complete') return { exitCode: consumed.exitCode };
      version = consumed.version;
    }

    const updateStatus = await deps.applyUpdate(config, version, log);
    if (updateStatus !== 'updated') {
      error(updateStatus === 'daemon-running'
        ? 'Update applied but old daemon is still running. Stop it manually and run "dkg start".'
        : 'Update failed. Check logs and retry.');
      return { exitCode: 1 };
    }
    log('Update applied. Run "dkg start" to start with the new version.');
    return { exitCode: 0 };
  }

  const requested = requestedTarget(options.versionOrRef);
  error(await deps.describeSourceRefusal(state, {
    allowPrerelease: allowPre,
    ...(requested ? { resolveTarget: () => deps.resolveExplicitTarget(requested, allowPre) } : {}),
  }));
  return { exitCode: 1 };
}

export function registerUpdateCommand(
  program: Command,
  deps?: ManualUpdateDependencies,
  runtime: {
    writeStdout: (message: string) => void;
    writeStderr: (message: string) => void;
    setExitCode: (code: 1 | 2) => void;
  } = {
    writeStdout: (message) => console.log(message),
    writeStderr: (message) => console.error(message),
    setExitCode: (code) => { process.exitCode = code; },
  },
): void {
  program
    .command('update [versionOrRef]')
    .description('Check for and apply DKG node updates (blue-green swap)')
    .option('--check', 'Only check for updates, do not apply')
    .option('--allow-prerelease', 'Allow pre-release target versions')
    .option('--no-verify-tag', 'Skip signed-tag verification for version/tag updates')
    .action(async (
      versionOrRef: string | undefined,
      opts: { check?: boolean; allowPrerelease?: boolean },
    ) => {
      const outcome = await runManualUpdateWorkflow({
        versionOrRef,
        check: opts.check,
        allowPrerelease: opts.allowPrerelease,
      }, deps, {
        writeStdout: runtime.writeStdout,
        writeStderr: runtime.writeStderr,
      });
      if (outcome.exitCode !== 0) runtime.setExitCode(outcome.exitCode);
    });
}
