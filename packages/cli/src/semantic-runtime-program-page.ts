import { createHash } from 'node:crypto';

export interface ProgramPageOptions {
  limit?: number;
  cursor?: string;
  search?: string;
  excludeProgramPrefixes?: string[];
  caller?: string;
}

/** Keyset pages have live semantics: insertions before the cursor appear on a new traversal. */
export function programPage<T extends { operationIri: string; binding?: { enabled: boolean; program: { programIri: string } } }>(
  graph: string, operations: readonly string[], inspect: (operation: string) => T,
  options: ProgramPageOptions = {},
) {
  const limit = options.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 256) throw new Error('INVALID_PROGRAM_PAGE');
  const search = options.search ?? '';
  const prefixes = [...new Set(options.excludeProgramPrefixes ?? [])].sort();
  // Requests repeat their filters; bind the cursor without duplicating unbounded filter text.
  const scope = createHash('sha256').update(JSON.stringify([graph, options.caller ?? '', search, prefixes])).digest('base64url');
  let after = '';
  if (options.cursor) {
    try {
      const cursor = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8'));
      if (cursor.scope !== scope || typeof cursor.after !== 'string') throw new Error();
      after = cursor.after;
    } catch { throw new Error('INVALID_PROGRAM_PAGE_CURSOR'); }
  }
  let low = 0, high = operations.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (operations[mid]! <= after) low = mid + 1; else high = mid;
  }
  const items: T[] = [];
  let nextCursor: string | null = null;
  const query = search.toLowerCase();
  for (let i = low; i < operations.length; i++) {
    const item = inspect(operations[i]!);
    const program = item.binding?.program.programIri ?? '';
    if (item.binding?.enabled === false || prefixes.some(prefix => program.startsWith(prefix))
      || (query && !item.operationIri.toLowerCase().includes(query) && !program.toLowerCase().includes(query))) continue;
    if (items.length === limit) {
      nextCursor = Buffer.from(JSON.stringify({ scope, after: items.at(-1)!.operationIri })).toString('base64url');
      break;
    }
    items.push(item);
  }
  return { items, nextCursor };
}
