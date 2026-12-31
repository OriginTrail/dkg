import { Command } from 'commander';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const wiring = vi.hoisted(() => ({ mode: 'build', readPid: vi.fn() }));
vi.mock('../src/config.js', async (original) => ({
  ...await original<typeof import('../src/config.js')>(),
  configExists: () => true,
  loadConfig: async () => ({ nodeRole: 'edge', query: { readGraphs: wiring.mode } }),
  readPid: wiring.readPid,
}));
import { registerLifecycleCommands } from '../src/commands/lifecycle.js';
let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'dkg-start-read-graph-'));
  vi.stubEnv('DKG_HOME', home);
  wiring.readPid.mockReset().mockRejectedValue(new Error('past-read-graph-guard'));
  vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await writeFile(join(home, 'previous-version'), '10.0.27');
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); });
it('refuses dkg start before it can reach process startup, and lets off pass the same guard', async () => {
  const run = () => { const program = new Command(); registerLifecycleCommands(program); return program.parseAsync(['node', 'dkg', 'start']); };
  wiring.mode = 'build';
  await expect(run()).rejects.toThrow('exit');
  expect(wiring.readPid).not.toHaveBeenCalled();
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('query.readGraphs'));
  wiring.mode = 'off';
  await expect(run()).rejects.toThrow('past-read-graph-guard');
  expect(wiring.readPid).toHaveBeenCalledOnce();
});
