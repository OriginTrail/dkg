/**
 * A file system of a fixed size that a test can fill up (Linux only: a tmpfs, mounted with `sudo` when the test does
 * not run as root). It is a real one: a full disk answers ENOSPC to every process that writes there, and `statfs`
 * tells what is left.
 */
import { execFile } from 'node:child_process';
import { closeSync, openSync, statfsSync, writeSync } from 'node:fs';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const MIB = 1024 * 1024;

async function asRoot(command: string, args: string[]): Promise<void> {
  const options = { timeout: 15_000 };
  if (process.getuid?.() === 0) await run('env', [command, ...args], options);
  else await run('sudo', ['-n', command, ...args], options);
}

export class SmallDisk {
  private readonly filler: string;

  private constructor(readonly root: string) {
    this.filler = join(root, 'filler.bin');
  }

  /** Throws `NOT RUN: …` when this machine does not let us mount one, so that the test fails instead of passing. */
  static async mount(sizeMiB: number): Promise<SmallDisk> {
    const root = await mkdtemp(join(tmpdir(), 'dkg-small-disk-'));
    const owner = `uid=${process.getuid?.()},gid=${process.getgid?.()}`;
    try {
      await asRoot('mount', ['-t', 'tmpfs', '-o', `size=${sizeMiB}m,mode=0700,${owner}`, 'tmpfs', root]);
    } catch (error) {
      await rmdir(root);
      throw new Error(`NOT RUN: a tmpfs could not be mounted here, which needs root or sudo without a password: ${
        (error as Error).message}`, { cause: error });
    }
    const disk = new SmallDisk(root);
    const { blocks, bsize } = statfsSync(root);
    if (blocks * bsize !== sizeMiB * MIB) {
      await disk.unmount();
      throw new Error(`NOT RUN: ${root} is not the ${sizeMiB} MiB file system we asked for (${blocks * bsize} bytes)`);
    }
    return disk;
  }

  /** What an ordinary user can still write, read the way the node reads it. */
  free(): number {
    const { bavail, bsize } = statfsSync(this.root);
    return bavail * bsize;
  }

  /** Take room until at most `bytes` are left. The node may write meanwhile, so the room is read before each step. */
  leave(bytes: number): void {
    const block = Buffer.alloc(MIB);
    const file = openSync(this.filler, 'a');
    try {
      for (let room = this.free() - bytes; room > 0; room = this.free() - bytes) {
        writeSync(file, block, 0, Math.min(room, block.length));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOSPC') throw error;
    } finally {
      closeSync(file);
    }
  }

  /** Leave nothing. Call it again before each step: a process that gives up on a write may give its room back. */
  fill(): void {
    for (let attempt = 0; attempt < 10; attempt++) {
      this.leave(0);
      if (this.free() === 0) return;
    }
    throw new Error(`The disk is not full: ${this.free()} bytes are free after filling it ten times`);
  }

  /** Give back everything `leave` and `fill` took. */
  async clear(): Promise<void> {
    await rm(this.filler, { force: true });
  }

  /** Everything on it is gone afterwards. Stop the processes that use it first. */
  async unmount(): Promise<void> {
    try {
      await asRoot('umount', [this.root]);
    } catch {
      // Something still has a file open: detach it now, and the kernel frees it with the last user.
      await asRoot('umount', ['-l', this.root]);
    }
    await rmdir(this.root);
  }
}
