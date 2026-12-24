// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

export function running(pid) {
  // kill(pid, 0) succeeds for exited grandchildren waiting to be reaped by PID 1.
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  if (ps.error) throw ps.error;
  if (ps.status === 1 && !ps.stdout.trim() && !ps.stderr.trim()) return false;
  assert.equal(ps.status, 0, ps.stderr);
  return !ps.stdout.trim().startsWith('Z');
}
