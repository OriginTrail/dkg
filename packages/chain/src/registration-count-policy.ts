// SPDX-License-Identifier: Apache-2.0
export type RegistrationBlock = Readonly<{ height: number; hash: string }>;

/** Omit for a plain historical count. Match the observed block unless
 * confirmation depth permits an agreed replacement or a matching replay.
 * compareAt requires the same provider to establish both counts. */
export type RegistrationCountPolicy = (
  | { mode: 'pinned' }
  | (RegistrationBlock & { mode: 'match' })
  | (RegistrationBlock & { mode: 'allow-confirmed-replacement'; replay?: RegistrationBlock })
) & { compareAt?: number };
