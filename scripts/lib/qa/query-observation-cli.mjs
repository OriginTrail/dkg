import { decodeCaptureFrame } from './capture-frame.mjs';
import { readFileSync } from 'node:fs';
import { parseObservation, assertObservation, resultExit } from './query-observation.mjs';
// stdin: curl exit status LF HTTP status LF response body. No credentials in diagnostics.
const [mode, binding = 'cnt', format = 'api', operator, expected] = process.argv.slice(2);
const { exit: transportExit, status: httpStatus, text: body } = decodeCaptureFrame(readFileSync(0, 'utf8'));
let result = parseObservation({
  transportExit, httpStatus, body, mode, binding,
  // "api-settling" is the API format under the poll policy (exit 3 while read authority settles).
  format: format === 'api-settling' ? 'api' : format, settling: format === 'api-settling',
});
if (operator !== undefined) result = assertObservation(result, operator, expected ?? '');
if (result.outcome === 'PASS') {
  if (mode === 'json') console.log(JSON.stringify({ result: { type: 'bindings', bindings: result.rows } }));
  else if (mode === 'bindings') console.log(JSON.stringify(result.rows));
  else console.log(result.value);
} else console.error(JSON.stringify({ outcome: result.outcome, reason: result.reason }));
process.exitCode = resultExit(result);
