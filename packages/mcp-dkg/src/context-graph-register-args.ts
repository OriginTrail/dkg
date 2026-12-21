// SPDX-License-Identifier: Apache-2.0

/** Arguments the MCP daemon client sends to register a context graph on chain. */
export interface RegisterContextGraphArgs {
  id: string;
  accessPolicy?: number;
  publishPolicy?: number;
  pcaAccountId?: string | bigint;
  /** The graph's publisher list (OT-RFC-76). Omitted, a curated graph lists the node's own author keys. */
  publishers?: string[];
}
