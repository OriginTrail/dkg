// SPDX-License-Identifier: Apache-2.0

/**
 * What an access key is for (OT-RFC-27): the node's local agent integration
 * it was made for, and whether its budget renews with the plan, so that it
 * holds for each epoch rather than for the key's lifetime. Kept in
 * `access-key-settings.json` beside the buyer's ledger, by key id: a key with
 * no settings is as keys always were, for no agent, with one budget.
 *
 * The settings stay out of the ledger's journal, whose shape the releases
 * before them read and a rollback hands back. Such a release reads every key
 * as one with a budget for its lifetime, with what it ever spent counted
 * against it: it spends no more than this one would. The file is replaced
 * whole, with mode 0600; it holds no secret.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeDurably } from './journal.js';

export const KEY_SETTINGS_FILE = 'access-key-settings.json';

/** A local agent integration of the node: its id, and its name when the key was made. */
export interface KeyAgent {
  id: string;
  name: string;
}

export interface KeySetting {
  agent?: KeyAgent;
  /** The key's budget holds for each epoch, starting again each epoch the plan pays for. */
  renewsWithPlan: boolean;
}

export class KeySettings {
  private reading: Promise<Map<string, KeySetting>> | undefined;
  private writing: Promise<unknown> = Promise.resolve();
  /** The settings once read; none before. */
  private held: ReadonlyMap<string, KeySetting> = new Map();

  constructor(readonly dir: string) {}

  /** The settings as read so far: none until the first read has finished. */
  read(): ReadonlyMap<string, KeySetting> {
    return this.held;
  }

  /** The settings, read once; a read that fails is tried again at the next use. */
  load(): Promise<Map<string, KeySetting>> {
    if (!this.reading) {
      const reading = readFile(join(this.dir, KEY_SETTINGS_FILE), 'utf8').then(
        (text) => new Map(Object.entries(JSON.parse(text) as Record<string, KeySetting>)),
        (err: unknown) => {
          if ((err as { code?: string }).code === 'ENOENT') return new Map<string, KeySetting>();
          throw err;
        },
      ).then((settings) => {
        this.held = settings;
        return settings;
      });
      reading.catch(() => {
        if (this.reading === reading) this.reading = undefined;
      });
      this.reading = reading;
    }
    return this.reading;
  }

  /** A key's settings, on disk then held; one write at a time, each of the whole file. */
  async set(keyId: string, setting: KeySetting): Promise<void> {
    const write = this.writing.then(async () => {
      const settings = await this.load();
      const next = new Map(settings).set(keyId, setting);
      await writeDurably(join(this.dir, KEY_SETTINGS_FILE), `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`);
      settings.set(keyId, setting);
    });
    this.writing = write.catch(() => undefined);
    return write;
  }
}
