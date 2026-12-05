import { spawnSync } from 'node:child_process';

const MAX_BLOB_BATCH_BYTES = 32 * 1024 * 1024;

export function commandFailure(command, result) {
  const detail = Buffer.from(result.stderr ?? '').toString('utf8').trim();
  return new Error(
    `${command} exited with status ${result.status ?? 'unknown'}${detail ? `: ${detail}` : ''}`,
  );
}

export function runGit(spawnProcess, args, repoRoot, input, maxBuffer = 64 * 1024 * 1024) {
  const result = spawnProcess('git', args, {
    cwd: repoRoot,
    encoding: null,
    maxBuffer,
    input,
  });
  if (result.error) throw result.error;
  if (result.signal) throw new Error(`git ${args[0]} terminated by ${result.signal}`);
  return result;
}

function parseBatchHeader(header, entry, command) {
  const [objectId, objectType, rawSize] = Buffer.from(header).toString('ascii').split(' ');
  const size = Number(rawSize);
  if (
    objectId !== entry.objectId
    || objectType !== 'blob'
    || !Number.isSafeInteger(size)
    || size < 0
  ) {
    throw new Error(`git cat-file ${command} returned invalid metadata for ${entry.objectId}`);
  }
  return size;
}

function attachBlobSizes(batchOutput, entries) {
  const lines = batchOutput.toString('ascii').trimEnd().split('\n');
  if (lines.length !== entries.length) {
    throw new Error('git cat-file --batch-check returned an unexpected number of entries');
  }
  return entries.map((entry, index) => ({
    ...entry,
    size: parseBatchHeader(lines[index], entry, '--batch-check'),
  }));
}

function blobBatches(entries) {
  const batches = [];
  let batch = [];
  let batchBytes = 0;
  for (const entry of entries) {
    if (batch.length > 0 && batchBytes + entry.size > MAX_BLOB_BATCH_BYTES) {
      batches.push(batch);
      batch = [];
      batchBytes = 0;
    }
    batch.push(entry);
    batchBytes += entry.size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

function decodeBlobBatch(batchOutput, entries) {
  const records = [];
  let offset = 0;
  for (const entry of entries) {
    const headerEnd = batchOutput.indexOf(0x0a, offset);
    if (headerEnd < 0) throw new Error('git cat-file --batch returned a truncated header');
    const size = parseBatchHeader(
      batchOutput.subarray(offset, headerEnd),
      entry,
      '--batch',
    );
    const contentStart = headerEnd + 1;
    const contentEnd = contentStart + size;
    if (contentEnd >= batchOutput.length || batchOutput[contentEnd] !== 0x0a) {
      throw new Error(`git cat-file --batch returned a truncated blob for ${entry.objectId}`);
    }
    records.push({ objectId: entry.objectId, contents: batchOutput.subarray(contentStart, contentEnd) });
    offset = contentEnd + 1;
  }
  if (offset !== batchOutput.length) {
    throw new Error('git cat-file --batch returned unexpected trailing output');
  }
  return records;
}

/** Read requested blob objects as bytes; callers own path selection and decoding. */
export function* readGitBlobs(objectIds, { repoRoot = process.cwd(), spawnProcess = spawnSync } = {}) {
  const entries = objectIds.map(objectId => ({ objectId }));
  if (entries.length === 0) return;

  const input = Buffer.from(`${entries.map((entry) => entry.objectId).join('\n')}\n`, 'ascii');
  const metadata = runGit(spawnProcess, ['cat-file', '--batch-check'], repoRoot, input);
  if (metadata.status !== 0) throw commandFailure('git cat-file --batch-check', metadata);

  for (const batch of blobBatches(attachBlobSizes(metadata.stdout, entries))) {
    const batchInput = Buffer.from(`${batch.map((entry) => entry.objectId).join('\n')}\n`, 'ascii');
    const expectedOutputBytes = batch.reduce((sum, entry) => sum + entry.size + 128, 0);
    const blobs = runGit(
      spawnProcess,
      ['cat-file', '--batch'],
      repoRoot,
      batchInput,
      Math.max(1024, expectedOutputBytes),
    );
    if (blobs.status !== 0) throw commandFailure('git cat-file --batch', blobs);
    yield* decodeBlobBatch(blobs.stdout, batch);
  }
}

