import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const HOOKS = fileURLToPath(new URL('../hooks', import.meta.url));

/**
 * An assistant runs a hook by the path in its settings. That path goes through
 * a link when the package was installed with pnpm or the checkout is linked.
 * Every hook answers `{}` when it has nothing to say; no answer at all means
 * that it did not run.
 */
describe('a hook whose folder is reached through a link', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-linked-hooks-'));
    fs.symlinkSync(HOOKS, path.join(root, 'hooks'), 'junction');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it.each(['capture-chat.mjs', 'inject-inbox.mjs', 'inject-session-context.mjs'])('%s runs', (hook) => {
    // A home and a workspace of its own, and an address where no node answers.
    const env = {
      PATH: process.env.PATH, HOME: root, USERPROFILE: root, DKG_WORKSPACE: root, DKG_API: 'http://127.0.0.1:9',
      DKG_CAPTURE_LOG: path.join(root, 'hook.log'),
    };
    const run = spawnSync(process.execPath, [path.join(root, 'hooks', hook), 'sessionStart'], { env, input: '{}', encoding: 'utf8' });
    expect({ status: run.status, answer: run.stdout.trim() }).toEqual({ status: 0, answer: '{}' });
  });
});
