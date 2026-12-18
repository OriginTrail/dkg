import { contractInterface } from '../_bootstrap/contracts.js';

const storage = contractInterface('PublishingConvictionStorage');

/** Ethers may leave forwarded storage errors undecoded on the logic handle. */
export function registrationErrorName(error: unknown): string | undefined {
  const cause = error as { revert?: { name?: string }; data?: unknown } | null;
  if (cause?.revert?.name != null) return cause.revert.name;
  if (typeof cause?.data !== 'string') return undefined;
  try { return storage.parseError(cause.data)?.name; }
  catch { return undefined; }
}
