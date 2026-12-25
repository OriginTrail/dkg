// The processes of the node that check.mjs starts. Its supervisor and its worker
// are detached, so they outlive the script unless somebody ends them.
// As a program, `node node-processes.mjs <npm prefix>` ends all of them.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Every process that runs the CLI installed under `prefix`, and what those
 * started. The prefix belongs to one run of the script, so no other node has it
 * in its command. A PID file doesn't do: it names only the worker, and between
 * two workers nobody.
 */
export function nodeProcesses(prefix) {
  const listed = spawnSync('ps', ['-axww', '-o', 'pid=', '-o', 'ppid=', '-o', 'command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`the processes could not be listed: ${listed.stderr || listed.error}`);
  const all = listed.stdout.split('\n').map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
    .map(([, pid, parent, command]) => ({ pid: Number(pid), parent: Number(parent), command }));
  if (!all.some(({ pid }) => pid === process.pid)) throw new Error('the list of processes lacks this one');
  const programs = [...new Set([prefix, existsSync(prefix) ? realpathSync(prefix) : prefix])]
    .flatMap((folder) => [`${folder}/bin/dkg `, `${folder}/lib/node_modules/@origintrail-official/dkg/dist/cli.js `]);
  const found = new Set(all.filter(({ command }) => programs.some((program) => `${command} `.includes(program))));
  for (const { pid } of found) for (const child of all) if (child.parent === pid) found.add(child);
  return [...found];
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const prefix = process.argv[2];
  if (!prefix) throw new Error('Which npm prefix?');
  // More than once: a supervisor can start a worker while the list is read.
  let left = nodeProcesses(prefix);
  for (let round = 0; left.length > 0 && round < 40; round += 1) {
    for (const { pid } of left) try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
    left = nodeProcesses(prefix);
  }
  if (left.length > 0) {
    console.error(`still running: ${left.map(({ pid, command }) => `${pid} ${command}`).join('; ')}`);
    process.exitCode = 1;
  }
}
