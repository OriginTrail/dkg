import { parseUint72Decimal } from '@origintrail-official/dkg-core/dist/protocol-limits.js';

export function positiveNodeId(raw: string) {
  const result = parseUint72Decimal(raw);
  if (result.ok && result.value === 0n) return { ok: false, reason: 'zero' } as const;
  return result;
}
