// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import yaml from 'js-yaml';
import { decodeAuthorAttestation } from './author-attestation-input.js';

export function loadStructuredFile(filePath: string): unknown {
  const content = readFileSync(filePath, 'utf8');
  if (filePath.endsWith('.json')) return JSON.parse(content);
  return yaml.load(content);
}

export function parsePreSignedAuthorAttestation(
  raw: unknown, cwd = process.cwd(),
) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('Empty author attestation');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = loadStructuredFile(resolve(cwd, raw));
  }
  return decodeAuthorAttestation(value);
}
