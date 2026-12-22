// Answers the first request with a fixed reply. MODE=empty-result sends a
// result with no fields. MODE=no-newline sends a valid result without the
// newline that ends a stdio message. MODE=exit exits without replying.
import { createInterface } from 'node:readline';

const mode = process.env.MODE;
if (mode === 'exit') process.exit(1);
createInterface({ input: process.stdin }).once('line', (line) => {
  const { id } = JSON.parse(line);
  const result = mode === 'empty-result'
    ? {}
    : { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fixture', version: '1.0.0' } };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + (mode === 'no-newline' ? '' : '\n'));
});
