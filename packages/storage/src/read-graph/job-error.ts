// SPDX-License-Identifier: Apache-2.0

/** A job cannot proceed on this read graph; it stays out of service. */
export class ReadGraphJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReadGraphJobError';
  }
}
