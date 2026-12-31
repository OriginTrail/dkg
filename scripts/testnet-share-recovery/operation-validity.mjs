// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { parsePromoteOperationIntent } from '../../packages/publisher/dist/promote-operation-intent.js';

// One verdict per input pair, in order. Failure to load the codec or read
// the structured input is a verification error, separate from invalid data.
const pairs = JSON.parse(readFileSync(0, 'utf8'));
const valid = pairs.map(([id, raw]) => {
  // The intent parser checks identity equality. The recovery binding
  // additionally restricts the identifier before accepting the envelope.
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(id)) return false;
  try {
    parsePromoteOperationIntent(raw, id);
    return true;
  } catch {
    return false;
  }
});
process.stdout.write(JSON.stringify(valid));
