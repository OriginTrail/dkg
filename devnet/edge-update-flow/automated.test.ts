/**
 * OT-RFC-41 Bundle B — Edge npm-only update + rollback flow integration test.
 *
 * The unit suite in `packages/cli/test/rfc-41-bundle-b.test.ts` covers
 * the LOGIC of `performNpmUpdateEdge` + `dkg rollback` (Edge branch)
 * with a mocked `_autoUpdateIo.exec`. That gets us 95% of the
 * confidence. The last 5% — that `npm install -g` actually mutates
 * disk, that the installed binary actually runs, that the
 * previous-version breadcrumb survives a real exec round-trip — is
 * what this integration test closes.
 *
 * The shell entry point and the wrapper use the same isolated registry
 * and package preparation. The runner emits the observed stages after
 * teardown. Run a frozen install and build first.
 *
 * Run via `pnpm test:devnet:edge-update-flow` from the repo root.
 */
import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const SCRIPT = resolve(REPO_ROOT, 'scripts', 'devnet-test-edge-update.sh');

describe('RFC-41 Bundle B — Edge npm-only update + rollback round-trip', () => {
  it('runs scripts/devnet-test-edge-update.sh to completion', async () => {
    expect(existsSync(SCRIPT), `expected ${SCRIPT} to exist`).toBe(true);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const proc = spawn('bash', [SCRIPT], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        // Honour any operator overrides the runbook documents, but
        // do not silently inject anything else — keep this transparent
        // for debugging.
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    proc.stdout.on('data', (c: Buffer) => {
      stdoutChunks.push(c);
      // Stream the script's progress so a stalled stage is visible
      // in CI logs without having to wait for the test to time out.
      process.stdout.write(c);
    });
    proc.stderr.on('data', (c: Buffer) => {
      stderrChunks.push(c);
      process.stderr.write(c);
    });

    const exitCode: number = await new Promise((res, rej) => {
      proc.once('error', rej);
      proc.once('close', (code) => res(code ?? -1));
    });

    if (exitCode !== 0) {
      const stderr = Buffer.concat(stderrChunks).toString('utf-8');
      const stdout = Buffer.concat(stdoutChunks).toString('utf-8');
      const tail = (s: string, n: number) => s.split('\n').slice(-n).join('\n');
      throw new Error(
        `devnet-test-edge-update.sh exited ${exitCode}\n` +
          `--- last 40 lines of stderr ---\n${tail(stderr, 40)}\n` +
          `--- last 40 lines of stdout ---\n${tail(stdout, 40)}`,
      );
    }

    const stdout = Buffer.concat(stdoutChunks).toString('utf-8');
    const cli = resolve(REPO_ROOT, 'packages/cli/package.json');
    const v1 = JSON.parse(readFileSync(cli, 'utf8')).version;
    const marker = '[edge-result] ';
    const results = stdout.split(/\r?\n/).filter(line => line.startsWith(marker));
    expect(results).toHaveLength(1);
    const { target, stages } = JSON.parse(results[0]!.slice(marker.length));
    expect(target).toEqual(expect.stringMatching(/\S/));
    expect(target).not.toBe(v1);
    expect(stages).toEqual([
      { stage: 'installed', version: v1 },
      { stage: 'previous', version: v1 },
      { stage: 'upgraded', version: target },
      { stage: 'rolledBack', version: v1 },
    ]);
  });
});
