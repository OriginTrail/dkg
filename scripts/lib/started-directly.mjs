// Whether a script was started itself, rather than imported by another one.
//
// Node gives a module its real path in `import.meta.url`, but keeps the path it
// was started with in `process.argv`. Compared as they are, a script that is
// reached through a link (a linked checkout, /tmp on macOS) does nothing and
// exits with 0, which reads like a check that passed.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Pass the script's own `import.meta.url`. */
export function startedDirectly(moduleUrl) {
  const [, started] = process.argv;
  if (!started) return false;
  try {
    return realpathSync(started) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    // With `node -e` the first argument stands there, which need not be a path.
    return false;
  }
}
