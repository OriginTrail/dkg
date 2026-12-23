// A hand-written stdio MCP server whose behaviour is chosen by MODE:
//   valid                  answers initialize and ping correctly
//   missing-field          initialize result has serverInfo but no protocolVersion
//   no-newline             initialize result without the newline that ends a message
//   stdout-noise           a plain-text stdout line, then a valid initialize result
//   stderr-noise           a stderr log line, then a valid initialize result
//   silent                 reads requests and never answers
//   exit                   exits before answering
//   exit-on-initialized    answers initialize, exits on notifications/initialized
//   noise-on-initialized   answers initialize, writes plain text to stdout on
//                          notifications/initialized
//   tail-after-ping        answers everything, then writes text without a newline
//   exit-after-ping        answers everything, then exits with code 1
//   stay-alive             answers everything, then outlives stdin and SIGTERM
import { createInterface } from 'node:readline';

const mode = process.env.MODE ?? 'valid';
if (mode === 'exit') process.exit(1);
if (mode === 'stay-alive') {
  setInterval(() => {}, 1_000);
  process.on('SIGTERM', () => {});
}

const initializeResult = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'raw-fixture', version: '1.0.0' } };
const send = (message, end = '\n') => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + end);

createInterface({ input: process.stdin }).on('line', (line) => {
  if (mode === 'silent') return;
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    if (mode === 'missing-field') {
      const result = { ...initializeResult };
      delete result.protocolVersion;
      return send({ id: message.id, result });
    }
    if (mode === 'stdout-noise') process.stdout.write('Starting DKG...\n');
    if (mode === 'stderr-noise') process.stderr.write('[fixture] starting\n');
    return send({ id: message.id, result: initializeResult }, mode === 'no-newline' ? '' : '\n');
  }
  if (message.method === 'notifications/initialized') {
    if (mode === 'exit-on-initialized') process.exit(1);
    if (mode === 'noise-on-initialized') process.stdout.write('ready\n');
    return;
  }
  if (message.method === 'ping' && mode === 'exit-after-ping') {
    return process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} })}\n`, () => process.exit(1));
  }
  if (message.method === 'ping') return send({ id: message.id, result: {} }, mode === 'tail-after-ping' ? '\nready' : '\n');
});
