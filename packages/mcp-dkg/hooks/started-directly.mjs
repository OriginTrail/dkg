import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Whether a hook was started itself, rather than imported by another hook or a
 * test. Pass its own `import.meta.url`.
 *
 * Node gives a module its real path there, but keeps the path it was started
 * with in `process.argv[1]`. An assistant's settings may name the hook by a path
 * through a link (a package installed with pnpm, a linked checkout), and by a
 * relative one. Compared as they are, the hook would end without doing anything.
 */
export function startedDirectly(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
