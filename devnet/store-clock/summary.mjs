// summary.mjs LANES OUT: one line for each machine, then every wait that did not end by itself, with what was open. It judges nothing.
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [dir, out] = process.argv.slice(2), text = [], details = [], cell = (value) => String(value).replaceAll('|', '/').replace(/\s+/g, ' ').slice(0, 220);
text.push('| Machine | Runs | Cases passed | Over 60 s | Waits that stood still | Ended once the clock went on | Never ended | Longest case |', '|---|---|---|---|---|---|---|---|');
for (const name of (existsSync(dir) ? readdirSync(dir) : []).sort()) {
  const file = join(dir, name, 'results.json'); if (!existsSync(file)) { text.push(`| ${name} | no results | | | | | | |`); continue; }
  const { job, results } = JSON.parse(readFileSync(file, 'utf8')), cases = results.flatMap((one) => one.cases), events = existsSync(join(dir, name, 'watch.jsonl')) ? readFileSync(join(dir, name, 'watch.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const count = (event) => events.filter((one) => one.event === event).length;
  text.push(`| ${job.name} | ${results.length} | ${cases.filter(({ status }) => status === 'passed').length} of ${cases.length} | ${cases.filter(({ ms }) => ms > 60_000).length} | ${count('STUCK')} | ${count('ends once the clock goes on')} | ${count('STILL STUCK')} | ${Math.round(Math.max(0, ...cases.map(({ ms }) => ms)) / 1000)} s |`);
  for (const { run, title, event, wait, clock, work, timers } of events.filter((one) => /STUCK/.test(one.event)).slice(0, 12)) {
    details.push(`- **${job.name}, run ${run}, ${title}**: ${event.toLowerCase()} at "${wait}", test clock ${clock}`,
      ...work.slice(0, 6).map((one) => `  - open: ${one.node}, \`${cell(one.key)}\`, since test clock ${one.clock}`), ...timers.slice(0, 8).map((one) => `  - timer of ${one.ms} ms, due at ${one.due}: ${cell(one.from.join(' < '))}`));
  }
  for (const { run, cases: own } of results) for (const one of own.filter(({ status }) => status === 'failed').slice(0, 3)) details.push(`- ${job.name}, run ${run}, ${one.title}: ${cell(one.message.split('\n')[0])}`);
}
const all = `${text.join('\n')}\n\n## What stood still\n\n${details.join('\n') || 'nothing'}\n`; writeFileSync(out, all); console.log(all);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, all.slice(0, 900_000));
