// plan.mjs NEW_CHECKOUT NEW_COMMIT OLD_CHECKOUT OLD_TAG: the machines as name=value lines for the workflow. $FILES: changed (test files added or changed since the older
// release), all, or paths with spaces between them. $MACHINES: how many for each version (empty: one for about 17 files, at most 20).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// Seconds of the longest files in an earlier run of all: [one run, with the second try and the one on Oxigraph]. The others take about five.
const times = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'times.json'), 'utf8')), weight = (file) => times[file]?.[1] ?? 5;
const [newDir, commit, oldDir, tag] = process.argv.slice(2), choice = (process.env.FILES || 'changed').trim(), PACKAGES = ['agent', 'publisher', 'query', 'storage', 'cli'];
if (!/^v\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(tag ?? '')) throw new Error('the older version must be the tag of a release');
const git = (...args) => execFileSync('git', ['-C', newDir, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n').filter(Boolean), folders = PACKAGES.map((p) => `packages/${p}/test`);
const files = (choice === 'changed' ? git('diff', '--name-only', '--no-renames', '--diff-filter=AM', tag, commit, '--', ...folders) : choice === 'all' ? git('ls-files', '--', ...folders) : choice.split(/\s+/))
  .filter((file) => /^packages\/(?:agent|publisher|query|storage|cli)\/test\/[\w./-]+\.test\.ts$/.test(file) && existsSync(join(newDir, file))).sort();
if (!files.length) throw new Error('no such test files');
const wanted = Number(process.env.MACHINES || Math.ceil(files.length / 17)); if (!Number.isInteger(wanted) || wanted < 1 || wanted > 40) throw new Error('machines must be a whole number from 1 to 40');
function machines(version, list) {
  const count = Math.min(wanted, list.length);
  if (choice === 'all' || choice === 'changed') { // The longest first, each to the machine with the least work.
    const lanes = Array.from({ length: count }, () => ({ load: 0, files: [] }));
    for (const file of [...list].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : 1))) { const lane = lanes.reduce((least, one) => (one.load < least.load ? one : least)); lane.load += weight(file); lane.files.push(file); }
    return lanes.map((lane, i) => ({ name: `${version}-${i + 1}`, version, files: lane.files.sort() }));
  }
  // Given paths in turns: a path that is given several times gets as many machines.
  return Array.from({ length: count }, (_, i) => ({ name: `${version}-${i + 1}`, version, files: list.filter((_file, k) => k % count === i) }));
}
const before = files.filter((file) => existsSync(join(oldDir, file))), jobs = [...machines('new', files), ...machines('old', before)];
console.error(`${files.length} files, ${before.length} of them in ${tag} as well`);
// The lists are too long for a matrix: a machine finds its own in the plan's artifact.
console.log(`versions=${JSON.stringify([{ version: 'new', ref: commit }, { version: 'old', ref: `refs/tags/${tag}` }])}\nmachines=${JSON.stringify(jobs.map(({ name, version }) => ({ name, version })))}\njobs=${JSON.stringify(jobs)}`);
