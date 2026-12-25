import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { parseDotenvValue } from '@origintrail-official/dkg-core';
import type { HermesProfileMetadata, HermesSetupState } from './types.js';

/**
 * Where Hermes' OpenAI-compatible api_server listens when the profile `.env`
 * sets neither `API_SERVER_HOST` nor `API_SERVER_PORT`. It is also the node's
 * default gateway URL.
 */
export const DEFAULT_HERMES_API_SERVER_URL = 'http://127.0.0.1:8642';

const API_SERVER_KEY_ENV = 'API_SERVER_KEY';
const API_SERVER_ENABLED_ENV = 'API_SERVER_ENABLED';
const API_SERVER_HOST_ENV = 'API_SERVER_HOST';
const API_SERVER_PORT_ENV = 'API_SERVER_PORT';

type HermesBridgeConfig = NonNullable<HermesSetupState['bridge']>;

export interface HermesApiServerEnvResult {
  /** Whether the profile `.env` now carries an active `API_SERVER_KEY`. */
  keyConfigured: boolean;
  /**
   * One message for each `API_SERVER_HOST` / `API_SERVER_PORT` that `.env`
   * already sets to something other than the gateway URL's value. Setup
   * keeps those values and then writes neither setting.
   */
  warnings: string[];
}

/**
 * Hermes' OpenAI-compatible api_server — the transport the Node UI chat
 * path forwards to — has refused to start without `API_SERVER_KEY` since
 * Hermes v0.15.0, even on loopback `127.0.0.1`. The adapter provisions the
 * key into the Hermes profile `.env` (the only place Hermes reads it from;
 * config.yaml support is not yet available upstream) so the
 * already-documented `hermes gateway run --replace` restart brings the
 * api_server online with auth, and the daemon forwards
 * `Authorization: Bearer <key>`. The same restart must also bring the
 * api_server up where the node calls it, so a gateway URL on another
 * loopback host or port sets `API_SERVER_HOST` / `API_SERVER_PORT` too
 * (see `alignApiServerListenAddress`).
 *
 * Only loopback gateways are provisioned: a remote/WSL `--gateway-url` points at
 * a Hermes whose `.env` lives on another host, so DKG cannot (and must not)
 * write it — that case relies on the `DKG_HERMES_API_SERVER_KEY` daemon
 * fallback instead. The existing key is never overwritten, nor is an existing
 * `API_SERVER_HOST` or `API_SERVER_PORT`, and disconnect preserves `.env`.
 */
export function maybeProvisionHermesApiServerEnv(
  profile: HermesProfileMetadata,
  bridge: HermesSetupState['bridge'] | undefined,
): HermesApiServerEnvResult {
  if (!shouldProvisionApiServerEnv(bridge)) return { keyConfigured: false, warnings: [] };
  const envPath = join(profile.hermesHome, '.env');
  if (!readActiveEnvVar(envPath, API_SERVER_KEY_ENV)) {
    upsertEnvVar(envPath, API_SERVER_KEY_ENV, generateApiServerKey());
  }
  if ((readActiveEnvVar(envPath, API_SERVER_ENABLED_ENV) ?? '').toLowerCase() !== 'true') {
    upsertEnvVar(envPath, API_SERVER_ENABLED_ENV, 'true');
  }
  return { keyConfigured: true, warnings: alignApiServerListenAddress(envPath, bridge.gatewayUrl) };
}

export function shouldProvisionApiServerEnv(
  bridge: HermesSetupState['bridge'] | undefined,
): bridge is HermesBridgeConfig & { gatewayUrl: string } {
  return bridge?.protocol === 'hermes-openai'
    && !!bridge.gatewayUrl
    && isLoopbackUrl(bridge.gatewayUrl);
}

/**
 * Point the api_server at the address the node calls. For a gateway URL of
 * the form `http://<loopback host>:<port>`, a missing `API_SERVER_HOST` or
 * `API_SERVER_PORT` is written from the URL. Hermes' default address
 * (`DEFAULT_HERMES_API_SERVER_URL`) gets no lines: Hermes listens there
 * without them, and a default profile `.env` stays as it was.
 *
 * A value that `.env` already sets is never changed. When one differs from
 * the URL, the URL is probably not Hermes' own address (a port mapping can
 * sit in between), so nothing is written and the returned messages say what
 * was kept and what was left out. Any other URL shape (https, a path or
 * query, or no explicit port, which includes `:80` because the URL parser
 * drops a default port) means something such as a TLS or path proxy sits in
 * front of Hermes, so the address stays the user's to set.
 */
function alignApiServerListenAddress(envPath: string, gatewayUrl: string): string[] {
  const url = new URL(gatewayUrl); // already parsed once by isLoopbackUrl
  if (url.protocol !== 'http:' || !url.port || url.href !== `${url.origin}/`) return [];
  const writeMissing = url.origin !== new URL(DEFAULT_HERMES_API_SERVER_URL).origin;
  const host = withoutBrackets(url.hostname);
  const settings = [
    {
      key: API_SERVER_HOST_ENV,
      wanted: host,
      current: readActiveEnvVar(envPath, API_SERVER_HOST_ENV),
      matches: (value: string) => withoutBrackets(value).toLowerCase() === host,
    },
    {
      key: API_SERVER_PORT_ENV,
      wanted: url.port,
      current: readActiveEnvVar(envPath, API_SERVER_PORT_ENV),
      matches: (value: string) => /^\d+$/.test(value) && Number(value) === Number(url.port),
    },
  ];
  const missing = settings.filter(({ current }) => current === undefined);
  const conflicts = settings.filter(({ current, matches }) => current !== undefined && !matches(current));
  if (conflicts.length === 0) {
    if (writeMissing) {
      for (const { key, wanted } of missing) upsertEnvVar(envPath, key, wanted);
    }
    return [];
  }
  const leftOut = writeMissing && missing.length
    ? ` and did not add ${missing.map(({ key, wanted }) => `${key}=${wanted}`).join(' or ')}`
    : '';
  return conflicts.map(({ key, current, wanted }) =>
    `${envPath} has ${key}=${current}, but the gateway URL ${gatewayUrl} needs ${key}=${wanted}. `
      + `Setup kept the existing value${leftOut}; if the node cannot reach Hermes, make them match and `
      + 'restart "hermes gateway run --replace -v".');
}

/** `[::1]` → `::1`: the URL parser keeps IPv6 brackets, Hermes wants a bare address. */
function withoutBrackets(host: string): string {
  return host.replace(/^\[(.*)\]$/, '$1');
}

export function isLoopbackUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost'
      || host === '::1'
      || host === '[::1]'
      || (isIP(host) === 4 && host.startsWith('127.'));
  } catch {
    return false;
  }
}

function generateApiServerKey(): string {
  // Any non-empty string is a valid Hermes API_SERVER_KEY; 32 random bytes
  // gives a 43-char URL-safe secret with no shell-hostile characters.
  return randomBytes(32).toString('base64url');
}

/**
 * Last uncommented `KEY=value` wins (dotenv semantics). Returns undefined
 * when the key is absent, blank, or only present in commented-out lines.
 */
function readActiveEnvVar(filePath: string, key: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  let value: string | undefined;
  for (const line of readFileSync(filePath, 'utf-8').split(/\r?\n/)) {
    const parsed = parseEnvLine(line);
    if (parsed && parsed.key === key) value = parsed.value;
  }
  return value && value.length > 0 ? value : undefined;
}

function parseEnvLine(line: string): { key: string; value: string } | null {
  const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
  if (!match) return null; // comments, blanks, malformed lines
  // parseDotenvValue (shared with the daemon via dkg-core) matches
  // python-dotenv so the key we read here is identical to the one Hermes loads.
  return { key: match[1], value: parseDotenvValue(match[2]) };
}

/**
 * Idempotently set `KEY=value` in a `.env`, replacing the last uncommented
 * occurrence in place (or appending) and preserving every other line. The
 * file is shared with the user / Hermes, so it is NOT ownership-marked; we
 * only ever touch the targeted key. Written `0600` because it holds a secret.
 */
function upsertEnvVar(filePath: string, key: string, value: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const lines = existsSync(filePath)
    ? readFileSync(filePath, 'utf-8').split(/\r?\n/)
    : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  let lastIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseEnvLine(lines[i]);
    if (parsed && parsed.key === key) lastIdx = i;
  }
  const next = `${key}=${value}`;
  if (lastIdx >= 0) lines[lastIdx] = next;
  else lines.push(next);
  try {
    // Before the write, so that the key never sits in a file others can read.
    if (existsSync(filePath)) chmodSync(filePath, statSync(filePath).mode & 0o600);
  } catch {
    // best-effort: Windows / restricted filesystems ignore POSIX modes
  }
  writeFileSync(filePath, `${lines.join('\n')}\n`, { mode: 0o600 });
}
