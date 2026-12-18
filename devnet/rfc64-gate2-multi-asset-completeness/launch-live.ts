import { resolve } from 'node:path';
import { installGate2RuntimeLaunchReceiptV1, prepareGate2RuntimeLaunchReceiptV1 } from './runtime-provenance.ts';

installGate2RuntimeLaunchReceiptV1(prepareGate2RuntimeLaunchReceiptV1(resolve(import.meta.dirname, '../..')));
await import('./run.ts');
