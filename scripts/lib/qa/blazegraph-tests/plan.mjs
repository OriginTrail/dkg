/** Which test files run on which machine, and with which of their package's configs. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** All test files of these packages run: about half of them open a store, often through a helper. */
export const WHOLE = ['agent', 'publisher', 'query', 'storage', 'cli'];
/** Of these only the files that name a store. */
export const SOME = ['random-sampling', 'epcis', 'node-ui', 'mcp-dkg', 'adapter-openclaw'];
/** CI runs the tests of this package with a newer Node, because programs need its WebAssembly. */
const NEWER_NODE = { files: 'packages/cli/', version: '26.8.2' };
const NAMES_A_STORE = /\b(?:Oxigraph(?:Worker)?Store|createTripleStore|GraphManager)\b|\bDKGAgent\.create\(/;
/** What a file takes when no earlier run has noted it. */
const USUAL_SECONDS = 5;

/**
 * Every test file that some config of its package takes, with that config. The unit config comes first: it starts no chain.
 * `listFiles(package, config)` gives the files of a config, `configs(package)` the names of the configs there are.
 */
export function testFiles({ root, configs, listFiles }) {
  const files = new Map();
  for (const name of [...WHOLE, ...SOME]) {
    for (const config of ['vitest.unit.config.ts', 'vitest.config.ts'].filter((one) => configs(name).includes(one))) {
      for (const inside of listFiles(name, config)) {
        const file = `packages/${name}/${inside}`;
        if (files.has(file)) continue;
        if (SOME.includes(name) && !NAMES_A_STORE.test(readFileSync(join(root, file), 'utf8'))) continue;
        files.set(file, config);
      }
    }
  }
  return files;
}

/** Whether the list leaves this file out: by its path, or by one with `*` for any letters of a name. */
const leftOut = (file, skip) => Object.keys(skip).some((path) =>
  new RegExp(`^${path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '[^/]*')}$`).test(file));

/** Whether somebody asked for all files. */
export const isAll = (choice) => ['', 'all'].includes(choice.trim());

/**
 * The files that somebody asked for: `all`, or paths of files and folders with spaces between them. A file that the list
 * leaves out runs only when it is named itself.
 */
export function chosen(files, choice, skip = {}) {
  const usual = [...files.keys()].filter((file) => !leftOut(file, skip));
  if (isAll(choice)) return usual;
  const found = new Set();
  for (const word of choice.trim().split(/\s+/)) {
    const path = word.replace(/^\.\//, '').replace(/\/$/, '');
    const matching = files.has(path) ? [path] : usual.filter((file) => file.startsWith(`${path}/`));
    if (!matching.length) throw new Error(`No test file that runs here: ${word}`);
    for (const file of matching) found.add(file);
  }
  return [...found];
}

/**
 * The longest files first, each to the machine that has the least to do. `node` is the usual version. The files that need
 * a newer one get machines of their own, as many as their part of the work, and at least one.
 */
export function planMachines(files, configs, seconds, machines, node) {
  if (!Number.isInteger(machines) || machines < 1 || machines > 40) throw new Error('The number of machines must be a whole number from 1 to 40');
  const time = (file) => seconds[file] ?? USUAL_SECONDS;
  const share = (own, count, version) => {
    const all = Array.from({ length: Math.min(count, own.length) }, () => ({ node: version, seconds: 0, files: [] }));
    for (const file of [...own].sort((a, b) => time(b) - time(a) || (a < b ? -1 : 1))) {
      const next = all.reduce((least, one) => (one.seconds < least.seconds ? one : least));
      next.seconds += time(file);
      next.files.push(file);
    }
    return all;
  };
  const work = (own) => own.reduce((sum, file) => sum + time(file), 0);
  const newer = files.filter((file) => file.startsWith(NEWER_NODE.files));
  const usual = files.filter((file) => !newer.includes(file));
  const forNewer = newer.length ? Math.max(1, Math.round((machines * work(newer)) / work(files))) : 0;
  const all = [...share(usual, Math.max(1, machines - forNewer), node), ...share(newer, forNewer, NEWER_NODE.version)];
  return all.map(({ node: version, files: own }, index) => ({
    machine: index + 1,
    node: version,
    files: own.sort().map((file) => ({ file, config: configs.get(file), seconds: time(file) })),
  }));
}
