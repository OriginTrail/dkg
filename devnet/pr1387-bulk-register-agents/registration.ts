import { decodeEvmError } from '@origintrail-official/dkg-chain';

/** Ethers may leave forwarded storage errors undecoded on the logic handle. */
export function registrationErrorName(error: unknown): string | undefined {
  const cause = error as { revert?: { name?: string }; data?: unknown } | null;
  return cause?.revert?.name ?? (typeof cause?.data === 'string' ? decodeEvmError(cause.data)?.name : undefined);
}
