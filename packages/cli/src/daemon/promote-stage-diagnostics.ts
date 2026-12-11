// SPDX-License-Identifier: Apache-2.0
import { getPromoteStep, type PromoteStepName } from '@origintrail-official/dkg-publisher';

export function diagnosticPromoteStage(error: unknown): PromoteStepName | 'unknown' {
  return getPromoteStep(error) ?? 'unknown';
}

/** Format only when crossing into an operator response or persisted job reason. */
export function formatPromoteMessage(error: unknown, message?: string): string {
  const text = message ?? (error instanceof Error ? error.message : String(error));
  const step = getPromoteStep(error);
  return step === undefined ? text : `[promote:${step}] ${text}`;
}
