/**
 * Oxigraph server binary resolver — fetch-on-install of the prebuilt
 * `oxigraph` executable for the host platform (Release 2, phase 2b
 * packaging; used by the opt-in supervisor in 2a).
 *
 * # Why fetch-on-install instead of bundling
 *
 * Oxigraph ships a single, self-contained executable per platform on its
 * GitHub releases (RocksDB is statically linked) — each is ~13–22 MB and
 * the six platform variants together are ~100 MB. Bundling all six into
 * the npm package would bloat every install for five binaries the host
 * will never run. Instead we resolve the one matching
 * `process.platform`/`process.arch` at first boot, verify it against a
 * pinned SHA-256, cache it under DKG_HOME, and reuse it forever after.
 *
 * # Integrity
 *
 * The SHA-256 of every pinned asset is baked in below
 * (`OXIGRAPH_ASSETS`), taken from the GitHub release API `digest` field
 * for v0.5.14. The downloaded bytes are hashed and compared before the
 * binary is ever marked executable or moved into place — a corrupted or
 * tampered download never becomes runnable. This is the same trust model
 * as a lockfile integrity hash: we trust the value we pinned at authoring
 * time, not whatever the host happens to download later.
 *
 * # When the download fails
 *
 * After an update, a node needs a release that it does not have yet. If it
 * cannot get it, the start goes on with the release pinned before, from the
 * cache and against its own checksum, unless the store may have been opened
 * by the new one already (`mayRunFormerRelease`). The next start tries the
 * download again.
 *
 * # Caveats
 *
 * - Linux release artifacts are glibc-only (`*_linux_gnu`); there is no
 *   musl build, so Alpine / distroless containers must fall back to the
 *   Docker image or a system-provided `oxigraph`. `resolveOxigraphAsset`
 *   cannot detect the libc at runtime, so the glibc binary is returned for
 *   every Linux host and the supervisor surfaces the load failure if the
 *   host is musl.
 * - macOS Gatekeeper quarantines files downloaded by a quarantine-aware
 *   downloader. We clear the `com.apple.quarantine` xattr best-effort
 *   after download so the spawned child isn't killed on first exec.
 *
 * Every external boundary (fetch, fs, platform/arch, xattr) is injectable
 * so the unit tests run without network or real downloads.
 */
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  access,
  chmod,
  constants,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * Pinned Oxigraph release. Bump deliberately: re-pin the checksums below, and
 * move the version and checksums that were here to `FORMER_OXIGRAPH_*`.
 */
export const OXIGRAPH_VERSION = '0.5.14';
export const OXIGRAPH_VERSION_PROBE_TIMEOUT_MS = 5_000;
const OXIGRAPH_VERSION_PROBE_KILL_GRACE_MS = 250;
const OXIGRAPH_VERSION_OUTPUT_MAX_BYTES = 4_096;

interface OxigraphAsset {
  /** GitHub release asset filename. */
  asset: string;
  /** SHA-256 of the asset bytes (GitHub release API `digest`, sans prefix). */
  sha256: string;
}

/**
 * Host (`${platform}-${arch}`) → release asset + integrity hash, pinned to
 * v0.5.14. Checksums are the GitHub release API `digest` values; re-fetch
 * and re-pin when bumping `OXIGRAPH_VERSION`.
 */
export const OXIGRAPH_ASSETS: Readonly<Record<string, OxigraphAsset>> = {
  'darwin-arm64': {
    asset: `oxigraph_v${OXIGRAPH_VERSION}_aarch64_apple`,
    sha256: 'd4cca380ea1ad39dbd57ab9de5b6a394efc17440b522f7c4030ec12ec907bde6',
  },
  'darwin-x64': {
    asset: `oxigraph_v${OXIGRAPH_VERSION}_x86_64_apple`,
    sha256: '1d15f746a749c6d8fe9a968f2c17083adbea6259992e60ced8a078492e668c67',
  },
  'linux-arm64': {
    asset: `oxigraph_v${OXIGRAPH_VERSION}_aarch64_linux_gnu`,
    sha256: '6c5c5b2472a74b658d91360624503f7f0b4cee477c37f74af0d173d1f0745c55',
  },
  'linux-x64': {
    asset: `oxigraph_v${OXIGRAPH_VERSION}_x86_64_linux_gnu`,
    sha256: '0798be325c7dde0faa58392435653736b67bf4c7b897d39267feb20e4d740ae2',
  },
  'win32-arm64': {
    asset: `oxigraph_v${OXIGRAPH_VERSION}_aarch64_windows_msvc.exe`,
    sha256: 'c07693853c9bd456bcc7c3b683aabe676721fb0f287a4170d587eb1c4b53d41f',
  },
  'win32-x64': {
    asset: `oxigraph_v${OXIGRAPH_VERSION}_x86_64_windows_msvc.exe`,
    sha256: 'c77e500efeda2382aae657f5893f6ab095afe5d6087a299ee31512ca0094d488',
  },
};

/**
 * The release that was pinned before this one. It is never downloaded: a node
 * that ran it still has it in its cache.
 */
export const FORMER_OXIGRAPH_VERSION = '0.5.8';

/** Host (`${platform}-${arch}`) → SHA-256 of the former release's asset. */
export const FORMER_OXIGRAPH_CHECKSUMS: Readonly<Record<string, string>> = {
  'darwin-arm64': '8ea2c129395b6ff5e98b754f868eefef2eb6bf0d93c64d3f281c0aa1e7fe7dbf',
  'darwin-x64': '7d23bc08eeb3f30b2d9f880a173ff2686999091c52ca9ea15e00bf92433e4f59',
  'linux-arm64': 'f4970b1b145ef280410f2334690017004983dd57a1fa449b188415730b3a6147',
  'linux-x64': 'c0cb0a3e747cfbc4a5b72ffc20b3eb9ebebf7f21f7b3deb447af3fd7abdcb112',
  'win32-arm64': 'e549d8705200c0cd6466cf822f7bbae4da07ede8fedad2351390141a58fdb1e3',
  'win32-x64': '9c847300f440e4571a41957d9f9d54272a52baa703b27267a1ab0ede2ca513f6',
};

const RELEASE_BASE = `https://github.com/oxigraph/oxigraph/releases/download/v${OXIGRAPH_VERSION}`;

export interface ResolvedOxigraphAsset {
  asset: string;
  sha256: string;
  url: string;
  /** Cache filename (stable across boots, version-stamped). */
  fileName: string;
}

/** The name of a release's executable in the managed cache. */
export function oxigraphFileName(version: string, platform: NodeJS.Platform = process.platform): string {
  return `oxigraph-v${version}${platform === 'win32' ? '.exe' : ''}`;
}

/**
 * Map a host to its release asset, or throw an actionable error for
 * platforms Oxigraph doesn't publish a self-contained binary for.
 */
export function resolveOxigraphAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ResolvedOxigraphAsset {
  const key = `${platform}-${arch}`;
  const entry = OXIGRAPH_ASSETS[key];
  if (!entry) {
    throw new Error(
      `No prebuilt Oxigraph ${OXIGRAPH_VERSION} binary for ${key}. ` +
        `Supported: ${Object.keys(OXIGRAPH_ASSETS).join(', ')}. ` +
        `Install \`oxigraph\` on PATH yourself, or use an external SPARQL endpoint ` +
        `(store.backend: 'sparql-http').`,
    );
  }
  return {
    asset: entry.asset,
    sha256: entry.sha256,
    url: `${RELEASE_BASE}/${entry.asset}`,
    fileName: oxigraphFileName(OXIGRAPH_VERSION, platform),
  };
}

// --------------------------------------------------------------------
// Injectable IO — tests pass mocks; production wires real fs/fetch/spawn.
// --------------------------------------------------------------------

export interface OxigraphBinaryIo {
  fetch: typeof globalThis.fetch;
  mkdir: typeof mkdir;
  writeFile: typeof writeFile;
  readFile: typeof readFile;
  chmod: typeof chmod;
  rename: typeof rename;
  rm: typeof rm;
  stat: typeof stat;
  access: typeof access;
  /** Read and parse the selected executable's own `--version` output. */
  probeVersion: (path: string, timeoutMs?: number) => Promise<string>;
  /** Clear the macOS quarantine xattr; best-effort, never throws. */
  clearQuarantine: (path: string) => Promise<void>;
}

function parseOxigraphVersionOutput(output: string): string | null {
  const labelledVersions = new Set<string>();
  const pattern = /(?:^|\s)oxigraph(?:\.exe)?(?:\s+version)?\s+v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?=\s|$)/giu;
  for (const match of output.matchAll(pattern)) {
    labelledVersions.add(match[1]);
  }
  if (labelledVersions.size !== 1) return null;
  return labelledVersions.values().next().value ?? null;
}

function defaultProbeVersion(
  path: string,
  timeoutMs = OXIGRAPH_VERSION_PROBE_TIMEOUT_MS,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let forceKillTimer: NodeJS.Timeout | undefined;
    const child = execFile(path, ['--version'], {
      encoding: 'utf8',
      killSignal: 'SIGTERM',
      maxBuffer: OXIGRAPH_VERSION_OUTPUT_MAX_BYTES,
      timeout: timeoutMs,
    }, (error, stdout, stderr) => {
      if (forceKillTimer) clearTimeout(forceKillTimer);
      const output = `${stdout}\n${stderr}`.trim();
      if (error) {
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          reject(new Error(
            `Oxigraph --version output from ${path} exceeded `
            + `${OXIGRAPH_VERSION_OUTPUT_MAX_BYTES} bytes`,
          ));
        } else if (error.killed) {
          reject(new Error(`Oxigraph --version probe for ${path} timed out after ${timeoutMs}ms`));
        } else {
          reject(new Error(
            `Unable to determine Oxigraph version from ${path}`
            + `${output ? `: ${output}` : ` (exit ${error.code ?? 'unknown'})`}`,
          ));
        }
        return;
      }
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > OXIGRAPH_VERSION_OUTPUT_MAX_BYTES) {
        reject(new Error(
          `Oxigraph --version output from ${path} exceeded `
          + `${OXIGRAPH_VERSION_OUTPUT_MAX_BYTES} bytes`,
        ));
        return;
      }
      const version = parseOxigraphVersionOutput(output);
      if (!version) {
        reject(new Error(
          `Unable to determine Oxigraph version from ${path}`
          + `${output ? `: ${output}` : ' (empty output)'}`,
        ));
        return;
      }
      resolve(version);
    });
    forceKillTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, timeoutMs + OXIGRAPH_VERSION_PROBE_KILL_GRACE_MS);
  });
}

function defaultClearQuarantine(path: string): Promise<void> {
  if (process.platform !== 'darwin') return Promise.resolve();
  return new Promise<void>((resolve) => {
    // `-d` removes the attribute; exit is ignored — a missing xattr (the
    // common case for non-quarantined files) exits non-zero and is fine.
    const child = spawn('xattr', ['-d', 'com.apple.quarantine', path], {
      stdio: 'ignore',
    });
    child.once('error', () => resolve());
    child.once('close', () => resolve());
  });
}

function defaultIo(): OxigraphBinaryIo {
  return {
    fetch: globalThis.fetch,
    mkdir,
    writeFile,
    readFile,
    chmod,
    rename,
    rm,
    stat,
    access,
    probeVersion: defaultProbeVersion,
    clearQuarantine: defaultClearQuarantine,
  };
}

export interface ResolvedOxigraphBinary {
  path: string;
  source: 'bundled' | 'system';
  version: string;
}

export interface ResolveOxigraphBinaryOptions {
  /** Directory to cache the binary under (e.g. `<DKG_HOME>/oxigraph`). */
  cacheDir: string;
  platform?: NodeJS.Platform;
  arch?: string;
  log?: (msg: string) => void;
  /** Download timeout in ms, for all tries together. Default 120_000 (binaries are ~20 MB). */
  timeoutMs?: number;
  /** The pauses before another try of a failed download, in ms. Default one second, then five. */
  retryPausesMs?: readonly number[];
  /**
   * Whether the former release may open this node's store, asked when the
   * pinned one cannot be had. Without it the former release is never used.
   */
  mayRunFormerRelease?: () => Promise<boolean>;
  /** System executable `--version` deadline. Default 5_000. */
  versionProbeTimeoutMs?: number;
  io?: Partial<OxigraphBinaryIo>;
  /**
   * Override the resolved asset (url + integrity hash + cache filename).
   * Production omits this and resolves from `platform`/`arch`; tests use
   * it to supply a checksum matching their mocked bytes.
   */
  asset?: ResolvedOxigraphAsset;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Heuristic musl detection on Linux: the published Oxigraph binaries are
 * glibc-linked, so on Alpine/musl hosts the pinned `linux-x64`/`linux-arm64`
 * asset still "resolves" but won't actually run. Probing for the musl dynamic
 * loader lets us prefer a system binary (or fail with an actionable error)
 * instead of downloading an incompatible one.
 */
async function isMuslLinux(io: OxigraphBinaryIo): Promise<boolean> {
  for (const loader of [
    '/lib/ld-musl-x86_64.so.1',
    '/lib/ld-musl-aarch64.so.1',
  ]) {
    try {
      await io.stat(loader);
      return true;
    } catch {
      // Not this loader — keep checking.
    }
  }
  return false;
}

/**
 * Look for an operator-installed `oxigraph` executable on `PATH`. Used as a
 * fallback for platforms we don't publish a pinned binary for (musl, win-arm,
 * …) so `store.backend: 'oxigraph-server'` still works there — matching the
 * remediation in resolveOxigraphAsset's error. We can't checksum a binary we
 * didn't pin, so integrity is the operator's responsibility (they installed
 * it). Returns the absolute path, or null if not found.
 */
async function resolveSystemOxigraphOnPath(
  io: OxigraphBinaryIo,
  platform: NodeJS.Platform,
): Promise<string | null> {
  const pathVar = process.env.PATH ?? '';
  if (!pathVar) return null;
  const sep = platform === 'win32' ? ';' : ':';
  const names = platform === 'win32' ? ['oxigraph.exe', 'oxigraph'] : ['oxigraph'];
  for (const dir of pathVar.split(sep)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        const s = await io.stat(candidate);
        if (!s.isFile()) continue;
        await io.access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not executable in this dir — keep scanning.
      }
    }
  }
  return null;
}

/** One request for the release: its bytes, or why there are none and whether the same request may work later. */
async function requestBinary(
  url: string, fetchFrom: OxigraphBinaryIo['fetch'], signal: AbortSignal,
): Promise<Uint8Array | { readonly failure: unknown; readonly mayPass: boolean }> {
  let res: Response;
  try {
    res = await fetchFrom(url, { redirect: 'follow', signal });
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
  } catch (failure) {
    return { failure, mayPass: true };
  }
  // Nobody reads the page that comes with a failure: free the connection.
  await res.body?.cancel().catch(() => undefined);
  return {
    failure: new Error(`Failed to download Oxigraph binary from ${url}: HTTP ${res.status} ${res.statusText}`),
    mayPass: res.status >= 500 || res.status === 429,
  };
}

/**
 * Download a pinned release. A node that has none yet cannot start without it,
 * so a server that is busy or a connection that breaks off is asked again. An
 * answer that will not change, such as a missing file, ends the download.
 */
async function downloadBinary(
  url: string,
  fetchFrom: OxigraphBinaryIo['fetch'],
  { signal, retryPausesMs, log }: {
    signal: AbortSignal; retryPausesMs: readonly number[]; log: (msg: string) => void;
  },
): Promise<Uint8Array> {
  for (let tries = 0; ; tries += 1) {
    const answer = await requestBinary(url, fetchFrom, signal);
    if (answer instanceof Uint8Array) return answer;
    const { failure, mayPass } = answer;
    const pauseMs = retryPausesMs[tries];
    if (!mayPass || pauseMs === undefined || signal.aborted) throw failure;
    log(`${failure instanceof Error ? failure.message : String(failure)}; trying again in ${pauseMs / 1_000} s…`);
    await sleep(pauseMs, undefined, { signal }).catch(() => { throw failure; });
  }
}

/**
 * Download the pinned release, verify it and put it in place. Written to a
 * temp sibling and then renamed, so a crash mid-write never leaves a truncated
 * binary that the cache-hit path would trust.
 */
async function installBinary(
  resolved: ResolvedOxigraphAsset, target: string,
  opts: ResolveOxigraphBinaryOptions, io: OxigraphBinaryIo, log: (msg: string) => void,
): Promise<void> {
  await io.mkdir(opts.cacheDir, { recursive: true });
  log(`Downloading Oxigraph ${OXIGRAPH_VERSION} (${resolved.asset})…`);
  const bytes = await downloadBinary(resolved.url, io.fetch, {
    signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
    retryPausesMs: opts.retryPausesMs ?? [1_000, 5_000],
    log,
  });
  const digest = sha256Hex(bytes);
  if (digest !== resolved.sha256) {
    throw new Error(
      `Oxigraph binary checksum mismatch for ${resolved.asset}: ` +
        `expected ${resolved.sha256}, got ${digest}. Refusing to run an unverified binary.`,
    );
  }

  const tmp = `${target}.${process.pid}.tmp`;
  await io.writeFile(tmp, bytes);
  await io.chmod(tmp, 0o755);
  await io.clearQuarantine(tmp);
  // rename() is not overwrite-safe on Windows: if `target` already exists
  // (e.g. a checksum-failed cache hit we're replacing) the rename throws and
  // the node can never self-heal a corrupt cache. Remove any stale target
  // first (best-effort; absent target is the common, fine case).
  await io.rm(target, { force: true }).catch(() => {});
  await io.rename(tmp, target);
  log(`Oxigraph ${OXIGRAPH_VERSION} binary verified and installed at ${target}`);
}

/** The former release from the cache, if the store may be opened with it and its checksum is right. */
async function formerBinary(
  opts: ResolveOxigraphBinaryOptions, platform: NodeJS.Platform, io: OxigraphBinaryIo,
): Promise<ResolvedOxigraphBinary | null> {
  const sha256 = FORMER_OXIGRAPH_CHECKSUMS[`${platform}-${opts.arch ?? process.arch}`];
  if (sha256 === undefined || !(await opts.mayRunFormerRelease?.())) return null;
  const path = join(opts.cacheDir, oxigraphFileName(FORMER_OXIGRAPH_VERSION, platform));
  const bytes = await io.readFile(path).catch(() => null);
  if (bytes === null || sha256Hex(bytes as Uint8Array) !== sha256) return null;
  return { path, source: 'bundled', version: FORMER_OXIGRAPH_VERSION };
}

/**
 * Resolve the executable plus the version metadata required for launch
 * capabilities. Pinned assets carry their pinned version; PATH fallbacks are
 * probed before they may be launched. Cached/downloaded assets are checksum
 * verified, marked executable, and installed atomically.
 */
export async function resolveOxigraphBinary(
  opts: ResolveOxigraphBinaryOptions,
): Promise<ResolvedOxigraphBinary> {
  const io = { ...defaultIo(), ...opts.io };
  const log = opts.log ?? (() => {});
  const platform = opts.platform ?? process.platform;

  // On Linux+musl the pinned (glibc) asset would download but not run, so a
  // system `oxigraph` on PATH is the only thing that works here. Detect and
  // short-circuit before resolving the asset so we never fetch an
  // incompatible binary. (Tests that inject `opts.asset` skip this.)
  if (!opts.asset && platform === 'linux' && (await isMuslLinux(io))) {
    const sys = await resolveSystemOxigraphOnPath(io, platform);
    if (sys) {
      const version = await io.probeVersion(sys, opts.versionProbeTimeoutMs);
      log(`musl libc detected; using system Oxigraph ${version} binary on PATH: ${sys}`);
      return { path: sys, source: 'system', version };
    }
    throw new Error(
      `No glibc-compatible prebuilt Oxigraph ${OXIGRAPH_VERSION} for this musl host. ` +
        `Install \`oxigraph\` on PATH yourself, or use an external SPARQL endpoint ` +
        `(store.backend: 'sparql-http').`,
    );
  }

  let resolved: ResolvedOxigraphAsset;
  try {
    resolved = opts.asset ?? resolveOxigraphAsset(platform, opts.arch);
  } catch (assetErr) {
    // No pinned binary for this platform. Before failing, honour the
    // error's own remediation and look for a system `oxigraph` on PATH.
    const sys = await resolveSystemOxigraphOnPath(io, platform);
    if (sys) {
      const version = await io.probeVersion(sys, opts.versionProbeTimeoutMs);
      log(`No pinned Oxigraph binary for this platform; using system Oxigraph ${version} on PATH: ${sys}`);
      return { path: sys, source: 'system', version };
    }
    throw assetErr;
  }
  const target = join(opts.cacheDir, resolved.fileName);
  // The pinned release is put into the cache before it first runs. So while
  // there is no file for it, it has not opened a store from here.
  const neverInstalled = await io.stat(target)
    .then(() => false, (error: NodeJS.ErrnoException) => error.code === 'ENOENT');

  // Cache hit: a previously-verified binary is present and still matches
  // the pinned checksum (guards against partial writes / on-disk drift).
  try {
    await io.stat(target);
    const existing = await io.readFile(target);
    if (sha256Hex(existing as Uint8Array) === resolved.sha256) {
      log(`Oxigraph ${OXIGRAPH_VERSION} binary cached at ${target}`);
      return { path: target, source: 'bundled', version: OXIGRAPH_VERSION };
    }
    log(`Cached Oxigraph binary at ${target} failed checksum — re-downloading.`);
  } catch {
    // Not present — fall through to download.
  }

  try {
    await installBinary(resolved, target, opts, io, log);
  } catch (failure) {
    const former = neverInstalled ? await formerBinary(opts, platform, io) : null;
    if (former === null) throw failure;
    log(
      `Could not get Oxigraph ${OXIGRAPH_VERSION} (${failure instanceof Error ? failure.message : String(failure)}). `
      + `This start goes on with the former version ${former.version} at ${former.path}; the next start tries the download again.`,
    );
    return former;
  }
  return { path: target, source: 'bundled', version: OXIGRAPH_VERSION };
}

/**
 * The Oxigraph binaries this node runs or ran, as the orphan reclaim may
 * recognise them: exact binaries, and pinned release files in the managed
 * cache, the same sources resolution takes a binary from. Nothing else in
 * those directories counts.
 */
export interface OxigraphBinaryLocations {
  /** Exact binaries: the one resolution selected, and the operator's `oxigraph` on PATH. */
  readonly exact: readonly string[];
  /**
   * The managed cache, where a file counts only as a pinned release
   * (`isPinnedOxigraphFile`): the versions earlier releases downloaded.
   */
  readonly cacheDir: string | null;
}

/**
 * Whether `fileName` is a pinned Oxigraph release as the managed cache names
 * them (`oxigraph-v<version>`, `.exe` on Windows).
 */
export function isPinnedOxigraphFile(fileName: string): boolean {
  return /^oxigraph-v\d+\.\d+\.\d+(?:\.exe)?$/.test(fileName);
}

/**
 * The locations for a resolved binary. An orphan from an earlier release may
 * run whichever binary that release resolved. The PATH lookup is skipped
 * when resolution already selected the PATH binary.
 */
export async function oxigraphBinaryLocations(
  selected: ResolvedOxigraphBinary,
  opts: { cacheDir: string; platform?: NodeJS.Platform; io?: Partial<OxigraphBinaryIo> },
): Promise<OxigraphBinaryLocations> {
  const pathBinary = selected.source === 'system'
    ? selected.path
    : await resolveSystemOxigraphOnPath({ ...defaultIo(), ...opts.io }, opts.platform ?? process.platform);
  return {
    exact: [...new Set([selected.path, ...(pathBinary ? [pathBinary] : [])])],
    cacheDir: opts.cacheDir,
  };
}
