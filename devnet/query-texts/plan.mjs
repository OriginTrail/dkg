// plan.mjs NEW_CHECKOUT NEW_COMMIT [OLD_CHECKOUT OLD_TAG]: the machines as name=value lines for the workflow. $PARTS: only these (for example "stores agent-3"), empty = all.
// The parts of agent, publisher and cli are the ones that ci.yml uses for that version.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const [newDir, commit, oldDir, tag] = process.argv.slice(2), wanted = (process.env.PARTS ?? '').split(/[\s,]+/).filter(Boolean);
if (tag && !/^v\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(tag)) throw new Error('the older version must be the tag of a release');
function machines(version, dir) {
  const rows = JSON.parse(execFileSync(process.execPath, ['scripts/ci/emit-test-matrices.mjs'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } }).replace(/^[^{]*/, ''));
  const node = readFileSync(join(dir, '.nvmrc'), 'utf8').trim(), ciNode = /bura-cli:[\s\S]*?node-version: ([\d.]+)/.exec(readFileSync(join(dir, '.github/workflows/ci.yml'), 'utf8'))?.[1];
  const split = ['agent:tornado-agent', 'publisher:tornado-publisher', 'cli:bura-cli'].flatMap((pair) => {
    const [lane, job] = pair.split(':'), own = (rows[job]?.include ?? []).filter(({ suite }) => suite === lane); if (!own.length) throw new Error(`${version}: ci.yml has no parts for ${lane}`);
    return own.map(({ row }, i) => ({ part: `${lane}-${i + 1}`, node: lane === 'cli' ? ciNode ?? node : node, lanes: [{ lane, job, row }] }));
  });
  return [...split, { part: 'stores', node, lanes: ['storage', 'query', 'epcis'].map((lane) => ({ lane })) }, { part: 'services', node, lanes: ['node-ui', 'random-sampling'].map((lane) => ({ lane })) }]
    .filter(({ part }) => !wanted.length || wanted.includes(part)).map(({ part, ...job }) => ({ name: `${version}-${part}`, version, ...job }));
}
const versions = [{ version: 'new', ref: commit }, ...(tag ? [{ version: 'old', ref: `refs/tags/${tag}` }] : [])];
// The new version first: its list is the one that decides.
const jobs = [...machines('new', newDir), ...(tag ? machines('old', oldDir) : [])]; if (!jobs.length) throw new Error('no machine has such a part');
console.log(`versions=${JSON.stringify(versions)}\njobs=${JSON.stringify(jobs)}`);
