/** What the results of a night mean: which red cases are new, and which are on the list of known ones. */

/** Stands for a file that fails outside its cases, for example while it loads. */
export const WHOLE_FILE = '(the file itself)';

/** The first line of a failure. What a server answered after its status is left out: it can be long, and it isn't ours. */
export function reasonOf(message) {
  const line = String(message ?? '').split('\n').find((one) => one.trim() && !/^\s+at /.test(one)) ?? '';
  return line.replace(/(\bfailed \(\d{3}\)).*/, '$1').trim().slice(0, 240);
}

/** One try of one file from Vitest's JSON report: the red cases with their reasons, and how many cases there were. */
export function readTry(result) {
  const red = {};
  let cases = 0;
  for (const { ancestorTitles, title, status, failureMessages } of result.assertionResults) {
    if (status === 'passed' || status === 'failed') cases += 1;
    if (status === 'failed') red[[...ancestorTitles, title].join(' > ')] = reasonOf(failureMessages?.[0]);
  }
  if (result.status === 'failed' && !Object.keys(red).length) red[WHOLE_FILE] = reasonOf(result.message);
  return { cases, red, seconds: Math.round((result.endTime - result.startTime) / 100) / 10 };
}

/** The list by file: name of the case → why it is red. */
export function listed(known, file) {
  return new Map(Object.entries(known.red[file] ?? {}).flatMap(([why, names]) => names.map((name) => [name, why])));
}

/** Whether a file needs its second try: some red case isn't on the list. */
export function needsAnotherTry(first, known, file) {
  const names = listed(known, file);
  return Object.keys(first.red).some((name) => !names.has(name));
}

/**
 * Judges one file. A red case counts as new when it isn't on the list, is red in the second try as well, which runs alone,
 * and is green on Oxigraph on the same machine. A try that left no result excuses nothing. A file that opened no store
 * says nothing about Blazegraph.
 */
export function judge(file, { first, second, oxigraph, namespaces }, known) {
  const names = listed(known, file);
  const found = { fresh: [], known: [], green: [], once: [], everywhere: [] };
  if (!first) return { ...found, missing: true };
  const isRed = (one, name) => name in one.red || WHOLE_FILE in one.red;
  for (const [name, reason] of Object.entries(first.red)) {
    if (names.has(name)) found.known.push({ name, why: names.get(name) });
    else if (second && !isRed(second, name)) found.once.push({ name, reason });
    else if (namespaces === 0 || (oxigraph && isRed(oxigraph, name))) found.everywhere.push({ name, reason });
    else found.fresh.push({ name, reason: second?.red[name] ?? reason });
  }
  for (const name of names.keys()) if (!(name in first.red)) found.green.push({ name, why: names.get(name) });
  return found;
}

/** The list as it would be after this night: new cases under `open`, without those that passed. */
export function nextList(known, judged) {
  const red = structuredClone(known.red);
  for (const [file, { fresh, green }] of judged) {
    for (const { name, why } of green) {
      red[file][why] = red[file][why].filter((one) => one !== name);
      if (!red[file][why].length) delete red[file][why];
    }
    if (fresh.length) (red[file] ??= {}).open = [...(red[file].open ?? []), ...fresh.map(({ name }) => name)];
    if (red[file] && !Object.keys(red[file]).length) delete red[file];
  }
  return { ...known, red: Object.fromEntries(Object.entries(red).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
/** A case's name goes into a table on GitHub, so nothing in it may be read as markup. */
const plain = (text) => text.replace(/[\r\n]+/g, ' ').replace(/[\\`|<>[\]*_]/g, (sign) => `\\${sign}`).slice(0, 300);

/** The page of a night. `problems` is empty when nothing new was found and everything ran. */
export function nightPage({ commit, image, plan, machines, known }) {
  const skipped = Object.keys(known.skip).length;
  const judged = new Map();
  const problems = [];
  const missing = [];
  let cases = 0;
  let withStore = 0;
  for (const { machine, files } of plan) {
    const own = machines.find((one) => one.machine === machine);
    if (!own) problems.push(`Machine ${machine} left no results (${plural(files.length, 'file')}).`);
    else if (!own.control) problems.push(`The control test of machine ${machine} did not behave as it should, so nothing ran there.`);
    if (!own?.control) continue;
    for (const { file } of files) {
      const record = own.files[file] ?? {};
      const result = judge(file, record, known);
      if (result.missing) { missing.push(file); continue; }
      judged.set(file, result);
      cases += record.first.cases;
      if (record.namespaces) withStore += 1;
    }
  }
  const all = (kind) => [...judged].flatMap(([file, result]) => result[kind].map((one) => ({ file, ...one })));
  const fresh = all('fresh');
  if (fresh.length) problems.unshift(`${plural(fresh.length, 'case')} failed on Blazegraph and ${fresh.length === 1 ? "isn't" : "aren't"} on the list.`);
  if (missing.length) problems.push(`${plural(missing.length, 'file')} did not finish.`);

  const lines = ['# All test files on Blazegraph', '',
    `Commit ${commit}, ${image.split('@')[0]}. ${judged.size} files with ${cases} cases ran, ${withStore} of them opened a store. `
      + `${plural(skipped, 'file')} of the built-in store's own tests ${skipped === 1 ? 'is' : 'are'} left out.`, '',
    ...(problems.length ? problems.map((one) => `- ❌ ${one}`) : ['✅ Nothing new failed.'])];
  const section = (title, text, ones) => {
    if (!ones.length) return;
    lines.push('', `## ${title}: ${ones.length}`, '', text, '');
    const files = Map.groupBy(ones, ({ file }) => file);
    for (const [file, own] of [...files].slice(0, 100)) {
      lines.push(`- \`${file}\``);
      for (const { name, reason } of own.slice(0, 20)) if (name) lines.push(`  - ${plain(name)}${reason ? `: ${plain(reason)}` : ''}`);
      if (own.length > 20) lines.push(`  - and ${own.length - 20} more`);
    }
    if (files.size > 100) lines.push(`- and ${files.size - 100} more files, in results.json`);
  };
  section('New', 'Red twice on Blazegraph, green on Oxigraph, and not on the list of known cases.', fresh);
  section('Did not finish', 'Their time was over, or their test process ended without a result.', missing.map((file) => ({ file })));
  section('On the list, but not red', 'Green, renamed or gone. Take them off the list when that lasts for a few nights.', all('green'));
  section('Red once', 'Green in the second try, so they do not count.', all('once'));
  section('Red with either store', 'Not about Blazegraph: these cases fail on these machines anyway.', all('everywhere'));
  lines.push('', `${plural(all('known').length, 'case')} on the list failed as expected.`);
  return { text: `${lines.join('\n')}\n`, problems, judged, missing };
}
