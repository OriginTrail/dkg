// Copies the logs of a devnet run with keys, tokens and addresses masked. The devnet's own files with keys are read for
// their values only, and are never copied. A masked address keeps one label in all files of a job, so a log can still be followed.
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { once } from 'node:events';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const LOG_FILE = /\.(?:log(?:\.\d+)?|jsonl|md|txt)$|^(?:REPORT|PLAN)\.json$/;
// Files of a node with such a name hold keys. A log keeps its place whatever it is called: suites have names like
// v10-rs-wallet-rotation, and every line that is copied is masked.
const KEY_FILE = /token|wallet|keystore|delegators|secret/i;
const PLAIN_LOG = /\.log(?:\.\d+)?$/;
// Stores, snapshots and binaries: large, and no logs.
const NOT_LOGS = new Set(['oxigraph', 'swm-public-snapshots', 'node_modules', 'releases']);
const SECRET_NAME = /private|secret|mnemonic|token|password|seed/i;

function* files(root, depth = 6) {
  if (depth < 0 || !existsSync(root)) return;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const file = join(root, entry.name);
    if (entry.isDirectory() && !NOT_LOGS.has(entry.name)) yield* files(file, depth - 1);
    else if (entry.isFile()) yield file;
  }
}

function secretStrings(value, name = '', found = []) {
  if (typeof value === 'string') { if (SECRET_NAME.test(name) && value.length >= 16) found.push(value); }
  else if (Array.isArray(value)) for (const item of value) secretStrings(item, name, found);
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) secretStrings(item, key, found);
  return found;
}

/** The keys and tokens in the devnet's own files. */
export function collectSecrets(devnetDir) {
  const found = new Set();
  for (const file of files(devnetDir, 3)) {
    if (!KEY_FILE.test(basename(file)) || LOG_FILE.test(basename(file))) continue;
    const text = readFileSync(file, 'utf8');
    if (file.endsWith('.json')) {
      try { for (const value of secretStrings(JSON.parse(text))) found.add(value.replace(/^0x/, '')); } catch { /* not finished: nothing to learn from it */ }
    } else if (file.endsWith('.token')) {
      for (const line of text.split('\n')) if (line.trim() && !line.startsWith('#')) found.add(line.trim());
    }
  }
  return [...found];
}

const KEY_NAME = '(?:(?:private|admin|api|signing)[-_ ]?key|secret|mnemonic|password|token)';
// An address after such a name is not hidden here: it gets its label.
const NAMED_KEY = new RegExp(`(${KEY_NAME}\\\\?["']?\\s*[:=]\\s*\\\\?["']?)(?!<hidden>|0x[0-9a-f]{40}\\b)[^\\s"'\\\\,}]{8,}`, 'gi');
// With only a space between them, the value has to look like a key: "token refreshed" is a sentence. One that starts with
// 20 characters of the kind keys are made of is hidden as a whole word, unless it is a file path.
const NAMED_KEY_AFTER_SPACE = new RegExp(`(${KEY_NAME}\\s+["']?)(?!0x[0-9a-f]{40}\\b)(?=[\\w.~+/-]{20})([^\\s"'\\\\,}]*[^\\s"'\\\\,}.:;!?)\\]>])`, 'gi');
// ./… ../… ~/… .devnet/… /home/… , or with a first folder shorter than 20: words in small letters or a file's ending.
const FILE_PATH = /^(?:(?:~|\.[\w.-]*)\/|\/[A-Za-z]?[a-z0-9_.-]*\/|(?=[\w.-]{0,19}\/)(?:[a-z0-9_./-]+|[\w./-]+\.[a-z][a-z0-9]{0,7})(?::\d+)*$)/;

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A function that masks one line. */
export function createMasker(secrets = []) {
  const labels = new Map();
  const counts = {};
  const label = (kind, value) => {
    const key = `${kind}:${value.toLowerCase()}`;
    if (!labels.has(key)) labels.set(key, `<${kind}-${counts[kind] = (counts[kind] ?? 0) + 1}>`);
    return labels.get(key);
  };
  const exact = secrets.length
    ? new RegExp(`(?:0x)?(?:${[...secrets].sort((a, b) => b.length - a.length).map(escape).join('|')})`, 'gi') : null;
  return (line) => (exact ? line.replace(exact, '<hidden>') : line)
    .replace(/dkg_at_[\w-]+/g, '<hidden>')
    .replace(/\b(bearer\s+)(?!<hidden>)[^\s"'\\]+/gi, '$1<hidden>')
    .replace(NAMED_KEY, '$1<hidden>')
    .replace(NAMED_KEY_AFTER_SPACE, (all, name, value) => (FILE_PATH.test(value) ? all : `${name}<hidden>`))
    // An address, plain or padded to 32 bytes as in chain logs. Hashes stay: they are needed to follow a transaction.
    .replace(/0x(?:0{24})?([0-9a-f]{40})(?![0-9a-f])/gi, (all, address) => /^0+$/.test(address) ? all : label('wallet', address))
    .replace(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.]*\d)/g, (ip) =>
      /^(?:127\.|0\.0\.0\.0$)/.test(ip) || ip.split('.').some((part) => Number(part) > 255) ? ip : label('ip', ip))
    .replace(/(\/ip6\/)(?!::1?\/)([0-9a-f:]+)/gi, (_, prefix, ip) => prefix + label('ip', ip));
}

async function copyMasked(source, target, mask) {
  mkdirSync(dirname(target), { recursive: true });
  const skip = Math.max(0, statSync(source).size - MAX_FILE_BYTES);
  const out = createWriteStream(target);
  let first = skip > 0;
  if (first) out.write(`(the first ${skip} bytes of this log are left out)\n`);
  for await (const line of createInterface({ input: createReadStream(source, { start: skip }), crlfDelay: Infinity })) {
    // A cut line could show the rest of a key.
    if (first) { first = false; continue; }
    if (!out.write(`${mask(line)}\n`)) await once(out, 'drain');
  }
  out.end();
  await once(out, 'finish');
}

/**
 * Copies every log under `roots` ({ devnet: the nodes' own folder, run: what the job wrote }) to `target`/<name>. Returns how many.
 * A name that starts with "devnet" is a devnet's folder, where a file named after a key holds one.
 */
export async function saveLogs(roots, target, mask) {
  let count = 0;
  for (const [name, root] of Object.entries(roots)) {
    for (const file of files(root)) {
      const base = basename(file);
      if (!LOG_FILE.test(base) || (name.startsWith('devnet') && KEY_FILE.test(base) && !PLAIN_LOG.test(base))) continue;
      // Characters that an artifact's file names may not hold.
      await copyMasked(file, join(target, name, file.slice(root.length + 1).replace(/[":<>|*?\r\n]/g, '_')), mask);
      count++;
    }
  }
  return count;
}
