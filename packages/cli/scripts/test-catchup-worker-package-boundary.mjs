// SPDX-License-Identifier: Apache-2.0
import { checkCatchupWorker } from './catchup-worker-readiness.mjs';

const timing = await checkCatchupWorker(new URL('../dist/catchup-runner-worker-impl.js', import.meta.url));
console.log('Packaged catch-up worker ready', timing);
