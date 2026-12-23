import { LocalNode } from './network.js';
import { bundle, approve, sell } from './approve.js';

export const capabilities = [
  { num: 3, name: 'invoice-items', entry: 'items' },
  { num: 3, name: 'invoice-supplier', entry: 'supplier' },
  { num: 4, name: 'invoice-total', entry: 'total' },
  { num: 4, name: 'invoice-english', entry: 'english' },
] as const;

export function documentSource(entry: string) {
  return bundle('main.ts', ['local/invoice.ts'], {
    'main.ts': `import { ${entry} } from './local/invoice.ts';\nexport function run(text:string) { return ${entry}(text); }`,
  });
}

export async function documents(num: 3 | 4) {
  const node = new LocalNode(num);
  const calls = [];
  for (const cap of capabilities.filter((c) => c.num === num))
    calls.push(await approve(node, cap.name, documentSource(cap.entry)));
  await sell(node, calls);
}
