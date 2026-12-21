import fs from 'node:fs';
import path from 'node:path';

/** Package Turbo test inputs are also the source of shared-fixture coverage provenance. */
export function sharedTestInputs(root, name, task = 'test') {
  const file = path.join(root, 'packages', name, 'turbo.json');
  if (!fs.existsSync(file)) return [];
  const inputs = JSON.parse(fs.readFileSync(file, 'utf8')).tasks?.[task]?.inputs ?? [];
  return inputs.filter((input) => input.startsWith('$TURBO_ROOT$/')).map((input) => {
    const relative = input.slice('$TURBO_ROOT$/'.length);
    if (relative.includes('..') || /[*?{}[\]]/.test(relative)) throw new Error(`${name}: shared test inputs must name specific files`);
    return relative;
  }).sort();
}
