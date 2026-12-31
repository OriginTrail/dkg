// Where every devnet suite, devnet script and recovery harness runs, for devnet/_bootstrap/suite-manifest.test.ts.
// The places are in devnet/suites.json. Nothing here starts a process.

const DEVNET_SCRIPT = /^devnet-(?:test|probe|soak)(?:-[\w-]+)?\.(?:sh|mjs)$/;
export const isDevnetScript = (file) => DEVNET_SCRIPT.test(file);
/** The root scripts of the recovery harnesses, without the ones that run a part of a harness (…:unit, …:verify). */
export const isHarness = (name) => /^test:(?:m|gate)\d+:[\w-]+$/.test(name);

const PROGRAM = /^devnet\/(?!_)[\w-]+\/[\w.-]+(?<!\.test)\.(?:sh|[cm]?js)$/;
/**
 * The programs in the folders of devnet/ that somebody is meant to start: a root script or a guide (.md) in the folder
 * names them, or they begin with #!. `files`: their paths; `read(file)`: a file's text; `guidesOf(folder)`: the folder's guides.
 */
export function startablePrograms({ files, read, guidesOf, rootScripts }) {
  const commands = Object.values(rootScripts);
  return files.filter((file) => {
    if (!PROGRAM.test(file)) return false;
    const [, folder, name] = file.split('/');
    return read(file).startsWith('#!') || commands.some((command) => command.includes(file)) || guidesOf(folder).includes(name);
  });
}

/** The root scripts that `typecheck:devnet:harnesses` runs: every other type check of something in devnet/. */
export const harnessTypeChecks = (rootScripts) => Object.keys(rootScripts)
  .filter((name) => name.startsWith('typecheck:') && !['typecheck:devnet:suites', 'typecheck:devnet:harnesses'].includes(name)
    && /(?:^|\s)(?:devnet\/|@devnet\/)/.test(rootScripts[name]));

/**
 * The tsconfig files under devnet/ that no root script checks. `packageScripts(folder)`: the scripts of the folder's own
 * package.json, for a root script that calls its `typecheck` with --filter @devnet/<folder>.
 */
export function uncheckedTsconfigs({ files, rootScripts, packageScripts }) {
  const covered = new Set();
  for (const name of ['typecheck:devnet:suites', ...harnessTypeChecks(rootScripts)]) {
    const command = rootScripts[name] ?? '';
    const project = /\btsc (?:--project|-p) (\S+)/.exec(command)?.[1];
    if (project) covered.add(project);
    const folder = /--filter @devnet\/(\S+) typecheck$/.exec(command)?.[1];
    if (folder && /\btsc (?:--noEmit )?(?:--project|-p) tsconfig\.json/.test(packageScripts(folder).typecheck ?? '')) covered.add(`devnet/${folder}/tsconfig.json`);
  }
  return files.filter((file) => !covered.has(file));
}

const withoutComments = (file, source) => source.split('\n')
  .filter((line) => !(file.endsWith('.sh') ? /^\s*#/ : /^\s*(?:\/\/|\/?\*)/).test(line)).join('\n');

// The words a `for NAME in …; do` of a shell script goes through, with "${LIST[@]}" read from LIST=( … ).
function loopWords(source, name, before, file) {
  const loops = [...source.slice(0, before).matchAll(new RegExp(`\\bfor ${name} in ([^;\\n]+)`, 'g'))];
  if (!loops.length) throw new Error(`${file}: can't tell which scripts it starts with \${${name}}; name them, or loop over a list`);
  return loops.at(-1)[1].trim().split(/\s+/).flatMap((word) => {
    const list = /^"?\$\{(\w+)\[@\]\}"?$/.exec(word)?.[1];
    if (!list) return [word.replace(/^"|"$/g, '')];
    const body = new RegExp(`^\\s*${list}=\\(([^)]*)\\)`, 'm').exec(source)?.[1];
    if (body === undefined) throw new Error(`${file}: has no list ${list}=( … )`);
    return body.trim().split(/\s+/).map((entry) => entry.replace(/^"|"$/g, ''));
  });
}

/** Every devnet script that `entries` start, directly or through a script they start, with themselves. `read(file)` gives a script's text, or undefined. */
export function startedScripts(entries, read) {
  const seen = new Set();
  const waiting = [...entries];
  while (waiting.length) {
    const file = waiting.pop();
    if (seen.has(file)) continue;
    const text = read(file);
    if (text === undefined) {
      if (isDevnetScript(file)) throw new Error(`${file} is started, but it isn't in the scripts folder`);
      continue;
    }
    seen.add(file);
    const source = withoutComments(file, text);
    for (const [name] of source.matchAll(/(?<![\w-])_?(?:devnet|v10)-[a-z0-9-]+\.(?:sh|mjs)/g)) waiting.push(name);
    for (const match of source.matchAll(/(devnet-(?:test|probe|soak)-)\$\{(\w+)\}(\.(?:sh|mjs))/g)) {
      for (const word of loopWords(source, match[2], match.index, file)) waiting.push(`${match[1]}${word}${match[3]}`);
    }
  }
  return [...seen].filter(isDevnetScript).sort();
}

const HOW_TO_PLACE = 'Give it a place in devnet/suites.json: an entry in "networkExtras", which every night runs, or a line in "elsewhere" with the reason '
  + 'why the workflow does not start it.';

/**
 * What has no place, and places that say something untrue. `suites`: the folders with a suite; `scripts`: the devnet
 * scripts; `harnesses`: the root scripts of the recovery harnesses; `programs`: what startablePrograms found; `rootScripts`:
 * the scripts of package.json; `readSuite(id)`: the text of a suite folder's files.
 */
export function placementProblems({ list, suites, scripts, harnesses, programs = [], rootScripts = {}, read, readSuite }) {
  const problems = [];
  const entries = [...list.comprehensive, ...list.networkExtras];
  const started = startedScripts(entries.flatMap(({ script, starts }) => [script?.replace(/^scripts\//, ''), ...(starts ?? [])]).filter(Boolean), read);
  const placed = new Set([...started, ...entries.flatMap(({ id, script, pnpm }) => script ? [] : [id, pnpm].filter(Boolean))]);
  // A program runs when it is the script of an entry, or when an entry's root script starts something in its folder.
  const commands = entries.filter(({ script }) => !script).map(({ id, pnpm }) => rootScripts[pnpm ?? `test:devnet:${id}`] ?? '');
  for (const file of programs) {
    const folder = file.split('/')[1];
    if (entries.some(({ script }) => script === file)
      || commands.some((command) => command.includes(`devnet/${folder}/`) || command.split(/\s/).includes(`@devnet/${folder}`))) placed.add(file);
  }
  const known = [...suites, ...scripts, ...harnesses, ...programs];
  for (const name of known) {
    if (!placed.has(name) && !Object.hasOwn(list.elsewhere, name)) problems.push(`${name} runs nowhere. ${HOW_TO_PLACE}`);
  }
  for (const [name, reason] of Object.entries(list.elsewhere)) {
    if (!known.includes(name)) problems.push(`"elsewhere" names ${name}, which doesn't exist (any more). Take the line out.`);
    if (placed.has(name)) problems.push(`${name} is in "elsewhere" although the workflow starts it. Take the line out.`);
    if (!(String(reason).trim().length >= 20)) problems.push(`"elsewhere" gives no reason for ${name}`);
  }
  for (const { id, script, starts = [] } of entries) {
    const text = starts.length ? (script ? read(script.replace(/^scripts\//, '')) : readSuite(id)) ?? '' : '';
    for (const name of starts) if (!text.includes(name)) problems.push(`${id} says that it starts ${name}, but it doesn't name that script`);
  }
  return problems;
}
