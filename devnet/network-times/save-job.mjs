// The masked logs of a machine (run-job.sh), with the same rules as in the network tests.
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectSecrets, createMasker, saveLogs } from '../../scripts/lib/qa/network-logs.mjs';
const devnet = process.env.DEVNET_DIR || fileURLToPath(new URL('../../.devnet', import.meta.url)), { NETWORK_WORK: run, NETWORK_OUT: out } = process.env;
console.log(`${await saveLogs({ devnet, run }, join(out, 'logs'), createMasker(collectSecrets(devnet)))} logs saved`);
