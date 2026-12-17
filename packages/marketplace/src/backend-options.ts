// SPDX-License-Identifier: Apache-2.0
import type { ConnectorSettings } from './connector.js';

/** Shared by the setup API and the on-disk seller configuration. */
export function validateBackendOptions<T extends { kind?: unknown; api?: unknown; reasoningEffortWithTools?: unknown }>(
  b: T,
  path: string,
  Failure: new (message: string) => Error,
): asserts b is T & Pick<ConnectorSettings, 'api' | 'reasoningEffortWithTools'> {
  if (b.api !== undefined && b.api !== 'chat-completions' && (b.api !== 'responses' || b.kind !== 'openai')) {
    throw new Failure(`${path}.api must be chat-completions or, for OpenAI, responses`);
  }
  if (b.reasoningEffortWithTools !== undefined && (typeof b.reasoningEffortWithTools !== 'string' || !/^[a-z]{1,16}$/.test(b.reasoningEffortWithTools))) {
    throw new Failure(`${path}.reasoningEffortWithTools must be a reasoning effort, such as none or low`);
  }
}
