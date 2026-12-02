import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { analyzeTestSource, isScannableFile } from './disabled-test-scanner.mjs';
import { createTestFixtureImportResolver } from './test-fixture-imports.mjs';

export function auditTestFiles(filePaths, options) {
  const resolveTestImport = createTestFixtureImportResolver((file) => {
    try { return readFileSync(file, 'utf8'); } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EISDIR') return undefined;
      throw error;
    }
  });
  return filePaths.filter(isScannableFile).map((filePath) => ({
    filePath, ...analyzeTestSource(readFileSync(filePath, 'utf8'), filePath, { resolveTestImport, ...options }),
  }));
}

export function auditFiles(filePaths) {
  return auditTestFiles(filePaths).flatMap(({ disabled }) => disabled);
}

function git(args, cwd = process.cwd()) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function changedEntries(baseRevision, headRevision, cwd) {
  const entries = [];
  const fields = git([
    'diff',
    '--name-status',
    '-z',
    '--find-renames',
    '--find-copies-harder',
    '--diff-filter=ACDMR',
    baseRevision,
    headRevision,
  ], cwd).split('\0');

  for (let index = 0; index < fields.length - 1;) {
    const status = fields[index++];
    const firstPath = fields[index++];
    const secondPath = status.startsWith('R') || status.startsWith('C')
      ? fields[index++]
      : undefined;
    if (status.startsWith('R')) {
      if (isScannableFile(firstPath) || isScannableFile(secondPath)) {
        entries.push({
          basePath: isScannableFile(firstPath) ? firstPath : null,
          headPath: isScannableFile(secondPath) ? secondPath : null,
        });
      }
    } else if (status.startsWith('C')) {
      if (isScannableFile(secondPath)) {
        entries.push({ basePath: null, headPath: secondPath });
      }
    } else if (isScannableFile(firstPath)) {
      entries.push({
        basePath: status === 'A' ? null : firstPath,
        headPath: status === 'D' ? null : firstPath,
      });
    }
  }
  return entries;
}

/** Revision-owned blobs only: directories never masquerade as source files. */
function revisionSources(revision, cwd, contents) {
  const blobs = new Map(git(['ls-tree', '-r', '-z', revision], cwd).split('\0').flatMap(entry => {
    if (!entry) return [];
    const tab = entry.indexOf('\t');
    const [, type, oid] = entry.slice(0, tab).split(' ');
    return type === 'blob' ? [[entry.slice(tab + 1), oid]] : [];
  }));
  const read = (file) => {
    const oid = blobs.get(file);
    if (!oid) return undefined;
    if (!contents.has(oid)) contents.set(oid, git(['cat-file', 'blob', oid], cwd));
    return contents.get(oid);
  };
  // An unchanged test can gain a suppression through a changed fixture. Read
  // candidates in bounded batches instead of spawning Git once per test file.
  const preload = (files) => {
    const ids = [...new Set(files.map(file => blobs.get(file)).filter(oid => oid && !contents.has(oid)))];
    for (let start = 0; start < ids.length; start += 128) {
      const bytes = execFileSync('git', ['cat-file', '--batch'], {
        cwd, input: ids.slice(start, start + 128).join('\n') + '\n', maxBuffer: 64 * 1024 * 1024,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let offset = 0;
      while (offset < bytes.length) {
        const end = bytes.indexOf(10, offset);
        const [oid, type, length] = bytes.subarray(offset, end).toString('utf8').split(' ');
        const size = Number(length);
        if (end < 0 || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || bytes[end + 1 + size] !== 10) {
          throw new Error('Invalid Git source blob response');
        }
        contents.set(oid, bytes.subarray(end + 1, end + 1 + size).toString('utf8'));
        offset = end + size + 2;
      }
    }
  };
  return { blobs, read, preload };
}

export function computeDiffFindings(baseRevision, headRevision, cwd = process.cwd()) {
  const entries = changedEntries(baseRevision, headRevision, cwd);
  const contents = new Map();
  const base = revisionSources(baseRevision, cwd, contents);
  const head = revisionSources(headRevision, cwd, contents);
  const findings = (snapshot) => {
    const resolveTestImport = createTestFixtureImportResolver(snapshot.read);
    const cache = new Map();
    return (file) => {
      if (!file) return [];
      if (!cache.has(file)) cache.set(file, analyzeTestSource(snapshot.read(file), file, { resolveTestImport }).disabled);
      return cache.get(file);
    };
  };
  const baseFindings = findings(base), headFindings = findings(head);
  const selected = new Set(entries.flatMap(entry => [entry.basePath, entry.headPath]));
  const unchanged = [...head.blobs].filter(([file, oid]) => !selected.has(file) && isScannableFile(file) && base.blobs.get(file) === oid)
    .map(([file]) => file);
  head.preload(unchanged);
  const identities = (rows) => rows.map(row => row.fingerprint).sort().join('\n');
  for (const file of unchanged) {
    // Relative fixture imports are the only cross-file input to this scanner.
    if (!head.read(file).includes('./')) continue;
    if (identities(baseFindings(file)) !== identities(headFindings(file))) entries.push({ basePath: file, headPath: file });
  }
  const baseline = new Map();
  for (const entry of entries) {
    for (const finding of baseFindings(entry.basePath)) {
      baseline.set(finding.fingerprint, (baseline.get(finding.fingerprint) ?? 0) + 1);
    }
  }

  const results = entries.flatMap((entry) => headFindings(entry.headPath))
    .map((finding) => {
      const remaining = baseline.get(finding.fingerprint) ?? 0;
      if (remaining === 0) return { ...finding, verdict: 'new' };
      baseline.set(finding.fingerprint, remaining - 1);
      return { ...finding, verdict: 'grandfathered' };
    });
  return { results };
}

export function listTrackedFiles() {
  return git(['ls-files', '-z'])
    .split('\0')
    .filter(isScannableFile);
}

