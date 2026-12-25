/** Reads the workspace's `.dkg/config.yaml` for the capture hook, with the meaning `src/config.ts` gives it. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

/** The values of `chat:privacy` and `capture.privacy`. */
export const PRIVACY = ['private', 'team', 'public'];

/** False only when there is no such file: one that cannot be looked at is still there. */
export function isThere(file) {
  try {
    fs.statSync(file);
    return true;
  } catch (err) {
    return err.code !== 'ENOENT' && err.code !== 'ENOTDIR';
  }
}

export function findConfigFile(start) {
  let dir = path.resolve(start);
  const root = path.parse(dir).root;
  while (true) {
    const candidate = path.join(dir, '.dkg', 'config.yaml');
    if (isThere(candidate)) return candidate;
    if (dir === root) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Read the file with the YAML parser the MCP server uses, so both see the same
 * settings. Throws when it cannot be read or is not a list of settings.
 */
export function readConfigFile(cfgPath) {
  const text = fs.readFileSync(cfgPath, 'utf-8');
  // Loaded here, not at the top: the prompt event needs no config.
  const { parse } = createRequire(import.meta.url)('yaml');
  let settings;
  try {
    settings = parse(text) ?? {};
  } catch (err) {
    // The parser's own message quotes the file, which can hold a token.
    const line = err?.linePos?.[0]?.line;
    throw new Error(`not valid YAML${line ? ` (line ${line})` : ''}`);
  }
  if (!isMap(settings)) throw new Error('not a list of settings');
  if (!isMap(settings.capture ?? {})) throw new Error('`capture` is not a list of settings');
  return settings;
}

/** `null` stands for a value that is none of the three; no turn is shared then. */
export function readPrivacy(value) {
  const word = String(value ?? '').trim().toLowerCase() || 'team';
  return PRIVACY.includes(word) ? word : null;
}

/** Same reading as `asBool` in packages/mcp-dkg/src/config.ts. */
export function readAutoShare(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() === 'true' : value !== false;
}
