import { chown, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * A group a file made in `folder` does not get, which this process may give a file of its own: any, as root, else
 * one it is in that it is let give. Where it may give none, the group a file made there gets, which is then kept.
 */
export async function anotherGroup(folder: string): Promise<number> {
  const probe = join(folder, 'group-probe');
  await writeFile(probe, '');
  try {
    const made = await stat(probe);
    if (process.getuid?.() === 0) return made.gid + 1;
    for (const group of [process.getegid?.(), ...(process.getgroups?.() ?? [])]) {
      if (group === undefined || group === made.gid) continue;
      if (await chown(probe, made.uid, group).then(() => true, () => false)) return group;
    }
    return made.gid;
  } finally {
    await rm(probe, { force: true });
  }
}
