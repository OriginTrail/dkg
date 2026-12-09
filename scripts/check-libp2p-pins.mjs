#!/usr/bin/env node
// Fails when a published package's libp2p family dependency is not the exact
// version in pnpm-lock.yaml. See scripts/lib/libp2p-pins.mjs.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverPublishablePackages } from './lib/release-policy.mjs';
import { findLibp2pPinViolations, lockfileFamily } from './lib/libp2p-pins.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifests = discoverPublishablePackages(root)
  .map(({ packageJsonPath }) => JSON.parse(readFileSync(packageJsonPath, 'utf8')));
const lockFamily = lockfileFamily(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'));
const violations = findLibp2pPinViolations({ manifests, lockFamily });
for (const violation of violations) console.error(`libp2p pins: ${violation}`);
if (violations.length > 0) process.exit(1);
console.log(`libp2p pins: ${lockFamily.versions.size} family packages pinned exactly in ${manifests.length} published packages.`);
