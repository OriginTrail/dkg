import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { activeSlot, dkgDir, releasesDir, slotEntryPoint } from '../config.js';

/** Read only the manifest owning the selected CLI executable, never another slot layout. */
export function readSlotRelease(entryPoint: string): { version: string | null; readGraphPartition?: unknown } {
  try {
    const pkg = JSON.parse(readFileSync(join(dirname(dirname(entryPoint)), 'package.json'), 'utf-8')) as {
      version?: unknown; dkgCapabilities?: { readGraphPartition?: unknown };
    };
    return { version: typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : null,
      readGraphPartition: pkg.dkgCapabilities?.readGraphPartition };
  } catch { return { version: null }; }
}

export type RollbackTarget =
  | { kind: 'none'; reason: 'edge-missing' | 'edge-empty' | 'slots-uninitialized' }
  | { kind: 'none'; reason: 'slot-missing' | 'slot-unbuilt'; slot: 'a' | 'b' }
  | { kind: 'edge'; source: string; version: string }
  | { kind: 'core'; source: string; activeSlot: 'a' | 'b'; slot: 'a' | 'b'; directory: string; version: string | null; readGraphPartition?: unknown };

export function activeSlotVersion(slot: 'a' | 'b'): string | null {
  const entry = slotEntryPoint(join(releasesDir(), slot));
  return entry ? readSlotRelease(entry).version : null;
}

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
  const entryPoint = slotEntryPoint(directory);
  if (entryPoint === null) return { kind: 'none', reason: 'slot-unbuilt', slot };
  return { kind: 'core', activeSlot: current, source: `slot ${slot}`, slot, directory, ...readSlotRelease(entryPoint) };
}
