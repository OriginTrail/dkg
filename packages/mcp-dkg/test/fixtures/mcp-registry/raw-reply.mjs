// Answers the first request with a fixed reply, chosen by MODE:
//   valid          a complete initialize result, newline-terminated
//   missing-field  has serverInfo but no protocolVersion
//   no-newline     a valid result without the newline that ends a message
//   stdout-noise   a plain-text stdout line, then a valid result
//   stderr-noise   a stderr log line, then a valid result
//   silent         reads the request and never answers
//   exit           exits without answering
import { createInterface } from 'node:readline';

const mode = process.env.MODE ?? 'valid';
if (mode === 'exit') process.exit(1);
const valid = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'raw-fixture', version: '1.0.0' } };
createInterface({ input: process.stdin }).once('line', (line) => {
  if (mode === 'silent') return;
  const { id } = JSON.parse(line);
  const { protocolVersion, ...withoutVersion } = valid;
  const result = mode === 'missing-field' ? withoutVersion : valid;
  if (mode === 'stdout-noise') process.stdout.write('Starting DKG...\n');
  if (mode === 'stderr-noise') process.stderr.write('[fixture] starting\n');
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + (mode === 'no-newline' ? '' : '\n'));
});
