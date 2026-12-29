// Whether a script was started itself, rather than imported by another one.
//
// Node gives a module its real path in `import.meta.url`, but keeps the path it
// was started with in `process.argv`. Compared as they are, a script that is
// reached through a link (a linked checkout, /tmp on macOS) does nothing and
// exits with 0, which reads like a check that passed.
//
// Node answers the question itself with `import.meta.main`, but only from 22.18
// and 24.2 on. The versions we support start with 22.13, and where the answer is
// undefined every one of these scripts would do nothing again.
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
