/** What the results of a night mean: which red cases are new, and which are on the list of known ones. */
import { createHash } from 'node:crypto';

/** Stands for a file that fails outside its cases, for example while it loads. */
export const WHOLE_FILE = '(the file itself)';
/** Behind the name of a group whose preparation or clean-up fails. Its cases may not have run then. */
export const GROUP = ' > (the group itself)';

/** The first line of a failure. What a server answered after its status is left out: it can be long, and it isn't ours. */
export function reasonOf(message) {
  const line = String(message ?? '').split('\n').find((one) => one.trim()) ?? '';
  return line.replace(/(\bfailed \(\d{3}\)).*/, '$1').trim().slice(0, 240);
}

/** Tells two failures apart that begin with the same line, and doesn't keep what follows it. */
const digestOf = (message) => createHash('sha256').update(String(message ?? '')).digest('hex').slice(0, 16);

/** What stays the same of a reason from night to night: the beginning of its text, with a # for every number but a server's status. */
export const kindOf = (reason) => reason.replace(/^(?:(?:Assertion)?Error: )+/, '')
  .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{8,}\b|(?<!failed \(\d*)\d+(?:\.\d+)?/gi, '#').slice(0, 60).trim() || 'no text';

/**
 * One try of one file, from what `report.mjs` wrote: how many cases ran, what is red with its reason and a digest of the
 * whole text of all its errors, and which cases passed or were skipped. Nothing when the test process ended before the cases did.
 */
export function readTry({ state: ended, cases, errors, groups, strays, seconds }) {
  if (['queued', 'pending'].includes(ended) || cases.some(({ state }) => state === 'pending')) return undefined;
  const [red, texts, passed, skipped, count] = [{}, {}, [], [], new Map()];
  const fails = (name, message) => { red[name] = reasonOf(message); texts[name] = digestOf(message); };
  for (const { name, state, message } of cases) {
    // A second case with the same name is another one.
    count.set(name, (count.get(name) ?? 0) + 1);
    const own = count.get(name) > 1 ? `${name} (${count.get(name)})` : name;
    if (state === 'failed') fails(own, message);
    else (state === 'skipped' ? skipped : passed).push(own);
  }
  for (const { name, errors: own } of groups) fails(`${name}${GROUP}`, own.join('\n'));
  if (errors.length) fails(WHOLE_FILE, errors.join('\n'));
  return { cases: cases.length - skipped.length, red, texts, passed, skipped, seconds, ...(strays.length ? { strays: [...new Set(strays.map(reasonOf))].slice(0, 5) } : {}) };
}

/** Whether `one` is what `name` stands for, or belongs to the group or the file that it stands for. */
const isOrIn = (name, one) => name === one || name === WHOLE_FILE || (name.endsWith(GROUP) && one.startsWith(`${name.slice(0, -GROUP.length)} > `));

/**
 * What a try shows of a name: `red`, `passed`, `blocked` when it has no result because its file or group failed, `skipped`,
 * or `gone` when it isn't there. A file or a group has passed when one of its cases got to run.
 */
export function stateIn({ red, passed, skipped }, name) {
  const reds = Object.keys(red);
  if (name in red) return 'red';
  if ([...passed, ...reds].some((one) => isOrIn(name, one))) return 'passed';
  if (reds.some((one) => isOrIn(one, name))) return 'blocked';
  return skipped.some((one) => isOrIn(name, one)) ? 'skipped' : 'gone';
}

/** How many cases the control test has, in its two files (`*.control.mjs`). */
export const CONTROLS = 6;
/**
 * Whether the control test behaved on this store. On Blazegraph one case has to fail, because it finds none of two graphs
 * there. On the built-in store, with which a new failure is compared, every case passes.
 */
export function controlBehaves(cases, store) {
  const failing = store === 'oxigraph' ? [] : cases.filter(({ name }) => name.startsWith('HAS TO FAIL'));
  const others = cases.filter((one) => !failing.includes(one));
  return cases.length === CONTROLS && others.every(({ state }) => state === 'passed') && (store === 'oxigraph'
    || (failing.length === 1 && failing[0].state === 'failed' && /expected \[\] to deeply equal/.test(failing[0].message)));
}

/** The list by file: name of the case → its group on the list, and the beginnings of the reasons it is red for. */
export function listed(known, file) {
  return new Map(Object.entries(known.red[file] ?? {}).flatMap(([why, cases]) =>
    Object.entries(cases).map(([name, kinds]) => [name, { why, kinds: [kinds].flat() }])));
}

const asListed = (entry, reason) => reason !== undefined && Boolean(entry?.kinds.some((kind) => kindOf(reason).startsWith(kind)));

/** Whether a file needs its second try: something red isn't on the list, or not for that reason. */
export function needsAnotherTry(first, known, file) {
  const names = listed(known, file);
  return Object.entries(first.red).some(([name, reason]) => !asListed(names.get(name), reason));
}

/**
 * Judges one file. A red case counts as new when it isn't on the list with that reason, has passed in neither of the two
 * tries, the second of which runs alone, and isn't red on Oxigraph on the same machine with the very same text as in both of
 * them, also behind its first line: 0 rows here and 2 there are two faults. A try in which it did not get to run excuses nothing.
 */
export function judge(file, { first, second, oxigraph }, known) {
  const names = listed(known, file);
  const found = { fresh: [], known: [], green: [], once: [], everywhere: [], strays: [] };
  if (!first) return { ...found, missing: true };
  const tries = second ? [first, second] : [first];
  for (const name of new Set(tries.flatMap(({ red }) => Object.keys(red)))) {
    const entry = names.get(name);
    const reasons = tries.map(({ red }) => red[name]).filter((reason) => reason !== undefined);
    const usual = reasons.find((reason) => asListed(entry, reason));
    const others = reasons.filter((reason) => !asListed(entry, reason));
    const there = oxigraph?.red[name];
    const asThere = (one) => one?.red[name] === there && one.texts?.[name] === oxigraph.texts?.[name];
    if (usual !== undefined) {
      found.known.push({ name, why: entry.why, reason: usual });
      if (others.length) found.once.push({ name, reason: others[0], listed: entry.kinds[0] });
    } else if (tries.some((one) => stateIn(one, name) === 'passed')) found.once.push({ name, reason: others[0] });
    else if (there !== undefined && [first, second].every(asThere)) found.everywhere.push({ name, reason: others[0] });
    else {
      const shows = (one) => one && ['red', 'passed'].includes(stateIn(one, name));
      const differs = there !== undefined && tries.some((one) => name in one.red && !asThere(one));
      const without = [...(shows(first) && shows(second) ? [] : ['a second try']), ...(shows(oxigraph) ? [] : ['a try on Oxigraph'])].join(' and ');
      found.fresh.push({ name, reason: reasons.findLast((reason) => reason !== there) ?? there, ...(entry ? { listed: entry.kinds[0] } : {}), ...(without ? { without } : {}), ...(differs ? { there } : {}) });
    }
  }
  for (const [name, { why }] of names) if (tries.every((one) => ['passed', 'gone'].includes(stateIn(one, name)))) found.green.push({ name, why });
  for (const reason of new Set(tries.flatMap(({ strays }) => strays ?? []))) found.strays.push({ name: 'outside of its cases', reason });
  return found;
}

/** The list as it would be after this night: new cases under `open`, also with their earlier reasons, and without those that passed. */
export function nextList(known, judged) {
  const red = structuredClone(known.red);
  for (const [file, { fresh, green }] of judged) {
    const own = red[file] ?? {};
    const before = listed(known, file);
    for (const cases of Object.values(own)) for (const { name } of [...green, ...fresh]) delete cases[name];
    for (const { name, reason } of fresh) (own.open ??= {})[name] = before.has(name) ? [...before.get(name).kinds, kindOf(reason)] : kindOf(reason);
    const left = Object.entries(own).filter(([, cases]) => Object.keys(cases).length);
    if (left.length) red[file] = Object.fromEntries(left); else delete red[file];
  }
  return { ...known, red: Object.fromEntries(Object.entries(red).sort(([a], [b]) => (a < b ? -1 : 1))) };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
/** A case's name goes into a table on GitHub, so nothing in it may be read as markup. */
const plain = (text) => text.replace(/[\r\n]+/g, ' ').replace(/[\\`|<>[\]*_]/g, (sign) => `\\${sign}`).slice(0, 300);

/**
 * The page of a night. `problems` is empty when nothing new was found and everything ran. `gone`: the files on the list that
 * aren't there any more. `all`: whether every file was asked for.
 */
export function nightPage({ commit, image, plan, machines, known, gone = [], all: complete = false }) {
  const judged = new Map();
  const problems = [];
  const missing = [];
  const idle = [];
  let cases = 0;
  let skipped = 0;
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
      skipped += record.first.skipped.length;
      if (!record.first.cases && !Object.keys(record.first.red).length) idle.push({ file });
      if (record.namespaces) withStore += 1;
    }
  }
  const all = (kind) => [...judged].flatMap(([file, result]) => result[kind].map((one) => ({ file, ...one })));
  const fresh = all('fresh');
  if (fresh.length) problems.unshift(`${plural(fresh.length, 'case')} failed on Blazegraph and ${fresh.length === 1 ? "isn't" : "aren't"} on the list.`);
  if (missing.length) problems.push(`${plural(missing.length, 'file')} did not finish.`);
  const nowhere = all('everywhere').filter(({ name }) => name === WHOLE_FILE || name.endsWith(GROUP));
  if (nowhere.length) problems.push(`${plural(new Set(nowhere.map(({ file }) => file)).size, 'file')} did not run as a whole with either store.`);
  if (complete && withStore < known.withStore * 0.95) problems.push(`Only ${withStore} files opened a store, and it was ${known.withStore} when the list was made.`);

  const lines = ['# All test files on Blazegraph', '',
    `Commit ${commit}, ${image.split('@')[0]}. ${plural(cases, 'case')} ran in ${plural(judged.size, 'file')}, ${withStore} of which opened a store. ${plural(skipped, 'case')} were skipped. `
      + 'The list says which files are left out, and why.', '',
    ...(problems.length ? problems.map((one) => `- ❌ ${one}`) : ['✅ No new case failed.']),
    ...(all('strays').length ? ['', `⚠️ ${plural(all('strays').length, 'error')} outside of the cases, see below.`] : [])];
  const section = (title, text, ones) => {
    if (!ones.length) return;
    lines.push('', `## ${title}: ${ones.length}`, '', text, '');
    const files = Map.groupBy(ones, ({ file }) => file);
    for (const [file, own] of [...files].slice(0, 100)) {
      lines.push(`- \`${file}\``);
      for (const { name, reason, listed: before, without, there } of own.slice(0, 20)) {
        const notes = [before && `on the list for another reason: ${plain(before)}`, without && `no result from ${without}`, there && (there === reason ? 'on Oxigraph the text only begins like this' : `on Oxigraph: ${plain(there)}`)];
        if (name) lines.push(`  - ${plain(name)}${reason ? `: ${plain(reason)}` : ''}${notes.filter(Boolean).map((note) => ` (${note})`).join('')}`);
      }
      if (own.length > 20) lines.push(`  - and ${own.length - 20} more`);
    }
    if (files.size > 100) lines.push(`- and ${files.size - 100} more files, in results.json`);
  };
  section('New', 'Red twice on Blazegraph, not red with the same text on Oxigraph, and not on the list of known cases with it.', fresh);
  section('Did not finish', 'Their time was over, or their test process ended without a result.', missing.map((file) => ({ file })));
  section('Every case skipped', 'These files ran nothing.', idle);
  section('On the list, but not red', 'Green, renamed or gone. Take them off the list when that lasts for a few nights.', [...all('green'), ...gone.map((file) => ({ file, name: 'This file is gone.' }))]);
  section('Red once', 'Green in the other try, or red there as the list says. They do not count.', all('once'));
  section('Red with either store', 'Not about Blazegraph: these cases fail on these machines anyway.', all('everywhere'));
  section('Errors outside of the cases', 'Nobody waited for what failed here, so no case is red. In CI such an error ends the run as failed.', all('strays'));
  lines.push('', `${plural(all('known').length, 'case')} on the list failed as expected.`);
  return { text: `${lines.join('\n')}\n`, problems, judged, missing, withStore };
}
