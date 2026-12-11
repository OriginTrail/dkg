import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { activeSlot, dkgDir, releasesDir, slotEntryPoint } from '../config.js';

/** Version and capabilities come from the same CLI package, in git or npm layouts. */
export function readSlotRelease(slotDir: string): { version: string | null; readGraphPartition?: unknown } {
  for (const path of [join(slotDir, 'packages', 'cli', 'package.json'),
    join(slotDir, 'node_modules', '@origintrail-official', 'dkg', 'package.json')]) {
    try {
      const pkg = JSON.parse(readFileSync(path, 'utf-8')) as {
        version?: unknown; dkgCapabilities?: { readGraphPartition?: unknown };
      };
      return { version: typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null,
        readGraphPartition: pkg.dkgCapabilities?.readGraphPartition };
    } catch { /* try the other installed layout */ }
  }
  return { version: null };
}

export type RollbackTarget =
  | { kind: 'none'; reason: 'edge-missing' | 'edge-empty' | 'slots-uninitialized' }
  | { kind: 'none'; reason: 'slot-missing' | 'slot-unbuilt'; slot: 'a' | 'b' }
  | { kind: 'edge'; source: string; version: string }
  | { kind: 'core'; source: string; slot: 'a' | 'b'; directory: string; version: string | null; readGraphPartition?: unknown };

/** The target used both by the rollback command and read-graph startup checks. */
export async function readRollbackTarget(role: 'core' | 'edge'): Promise<RollbackTarget> {
  if (role === 'edge') {
    const source = join(dkgDir(), 'previous-version');
    if (!existsSync(source)) return { kind: 'none', reason: 'edge-missing' };
    const version = readFileSync(source, 'utf-8').trim();
    return version ? { kind: 'edge', source, version } : { kind: 'none', reason: 'edge-empty' };
  }
  const current = await activeSlot();
  if (current === null) return { kind: 'none', reason: 'slots-uninitialized' };
  const slot = current === 'a' ? 'b' : 'a';
  const directory = join(releasesDir(), slot);
  if (!existsSync(directory)) return { kind: 'none', reason: 'slot-missing', slot };
  if (slotEntryPoint(directory) === null) return { kind: 'none', reason: 'slot-unbuilt', slot };
  return { kind: 'core', source: `slot ${slot}`, slot, directory, ...readSlotRelease(directory) };
}
