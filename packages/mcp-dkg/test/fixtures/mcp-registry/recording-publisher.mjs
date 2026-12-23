// Stands in for mcp-publisher: appends its arguments to $CALLS as one JSON
// line and exits with $EXIT_CODE.
import { appendFileSync } from 'node:fs';

appendFileSync(process.env.CALLS, `${JSON.stringify(process.argv.slice(2))}\n`);
process.exitCode = Number(process.env.EXIT_CODE ?? 0);
