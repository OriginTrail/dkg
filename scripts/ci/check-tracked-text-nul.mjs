#!/usr/bin/env node

import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { commandFailure, readGitBlobs, runGit } from '../lib/git-blobs.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Every tracked file is inspected unless it is explicitly classified as an intentional binary.
// Keep this policy beside the scanner so a future CI controller can pin both together; never read
// an exclusion policy from the untrusted candidate checkout.
export const TRACKED_BINARY_PATHS = Object.freeze({
  suffixes: Object.freeze(['.docx', '.jpeg', '.jpg', '.png', '.zip']),
  basenames: Object.freeze(['.DS_Store']),
  exact: Object.freeze([
    'packages/evm-module/utils/converters/darwin-evm-contract-into-substrate-address',
    'packages/evm-module/utils/converters/linux-evm-contract-into-substrate-address',
  ]),
});

function nulSeparatedBuffers(buffer) {
  const values = [];
  let start = 0;
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) continue;
    if (index > start) values.push(buffer.subarray(start, index));
    start = index + 1;
  }
  if (start < buffer.length) values.push(buffer.subarray(start));
  return values;
}

function parseIndexEntries(buffer) {
  return nulSeparatedBuffers(buffer).map((record) => {
    const tab = record.indexOf(0x09);
    if (tab < 0) throw new Error('git ls-files --stage returned a malformed index entry');
    const [mode, objectId, stage] = record.subarray(0, tab).toString('ascii').split(' ');
    if (!mode || !/^[0-9a-f]+$/u.test(objectId ?? '') || !stage) {
      throw new Error('git ls-files --stage returned malformed entry metadata');
    }
    return { mode, objectId, stage, filePath: record.subarray(tab + 1) };
  });
}

function isExplicitBinaryPath(filePath) {
  const diagnosticPath = filePath.toString('utf8');
  // Binary exceptions are a text policy. Invalid UTF-8 must never acquire an
  // exception through replacement-character decoding, even when its decoded
  // suffix happens to look like a known binary format.
  if (!Buffer.from(diagnosticPath, 'utf8').equals(filePath)) return false;
  const basename = path.posix.basename(diagnosticPath);
  return TRACKED_BINARY_PATHS.exact.includes(diagnosticPath)
    || TRACKED_BINARY_PATHS.basenames.includes(basename)
    || TRACKED_BINARY_PATHS.suffixes.some((suffix) => diagnosticPath.endsWith(suffix));
}

/**
 * Yield regular staged files from Git's object database in bounded batches.
 * Candidate-controlled worktree paths are never opened; symlinks and gitlinks
 * are excluded by their index modes before any blob contents are requested.
 */
export function* readTrackedBlobs({
  repoRoot = REPO_ROOT,
  spawnProcess = spawnSync,
} = {}) {
  const listing = runGit(spawnProcess, ['ls-files', '--stage', '-z'], repoRoot);
  if (listing.status !== 0) throw commandFailure('git ls-files --stage', listing);
  const entries = parseIndexEntries(listing.stdout).filter((entry) =>
    entry.stage === '0'
    && (entry.mode === '100644' || entry.mode === '100755')
    && !isExplicitBinaryPath(entry.filePath));
  let index = 0;
  for (const { contents } of readGitBlobs(entries.map(entry => entry.objectId), { repoRoot, spawnProcess })) {
    yield { filePath: entries[index++].filePath, contents };
  }
}

/** Return non-binary tracked paths containing at least one literal NUL byte. */
export function findTrackedFilesWithNul({
  repoRoot = REPO_ROOT,
  readTrackedBlobs: readBlobs = readTrackedBlobs,
} = {}) {
  const offenders = [];
  for (const { filePath, contents } of readBlobs({ repoRoot })) {
    if (contents.includes(0)) offenders.push(filePath);
  }
  return offenders;
}

export function runTrackedTextNulCheck({
  log = console.log,
  logError = console.error,
  ...scanOptions
} = {}) {
  const offenders = findTrackedFilesWithNul(scanOptions);
  if (offenders.length === 0) {
    log('Tracked non-binary NUL-byte check passed.');
    return 0;
  }
  logError('Literal NUL byte(s) found in tracked non-binary files:');
  for (const filePath of offenders) {
    // Decode only for human diagnostics; file lookup above always uses the original bytes.
    logError(`  ${JSON.stringify(filePath.toString('utf8'))}`);
  }
  logError('Remove the NUL bytes or explicitly classify an intentional binary in the trusted scanner.');
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { repo: { type: 'string' } },
      strict: true,
      allowPositionals: false,
    });
    process.exitCode = runTrackedTextNulCheck({
      repoRoot: path.resolve(values.repo ?? REPO_ROOT),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
