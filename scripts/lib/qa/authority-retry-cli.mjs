// The wait a shell client makes before a retry of the retryable authority 503.
// argv: the retry (from 0), a file holding the answer's response headers.
// stdout: the wait in seconds. Exit 1: the client stops here.
import { readFileSync } from 'node:fs';
import { authorityRetryDelayMs } from './authority-retry.mjs';
import { captureRetryAfter } from './capture-frame.mjs';

const [retry, headersFile] = process.argv.slice(2);
let headers = '';
try { headers = readFileSync(headersFile, 'utf8'); } catch { /* no headers: the back-off alone decides */ }
const retryAfter = captureRetryAfter(headers);
const delayMs = authorityRetryDelayMs(Number(retry), retryAfter);
if (delayMs === null) process.exitCode = 1;
else console.log(delayMs / 1_000);
