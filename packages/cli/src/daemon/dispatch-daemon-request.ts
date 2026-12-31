// SPDX-License-Identifier: Apache-2.0
import {
  handleNodeUIRequest,
  type LlmSettingsCallbacks,
  type MetricsCollector,
  type RelayStatsProvider,
  type TelemetrySettingsCallbacks,
} from '@origintrail-official/dkg-node-ui';
import { canAdministerNode } from '../auth.js';
import { handleRequest, type HandleRequestInput } from './handle-request.js';
import { requestChatMemory } from './memory-tool-context.js';
import { hasRouteFor } from './route-access.js';

interface DashboardOptions {
  url: URL;
  staticDir: string;
  metricsCollector?: MetricsCollector;
  uiToken?: string;
  llmSettings?: LlmSettingsCallbacks;
  telemetrySettings?: TelemetrySettingsCallbacks;
  corsOrigin?: string | null;
  relayStatsProvider?: RelayStatsProvider;
  markMetricsConsumer?: () => void;
}

/** After admission and authentication, choose one memory namespace for
 * both dashboard history reads and channel writes, including inline turns. */
export async function dispatchDaemonRequest(input: HandleRequestInput, ui: DashboardOptions): Promise<void> {
  const { req, res, dashDb, authentication } = input;
  const memoryManager = requestChatMemory(input.memoryManager, authentication);
  const handled = hasRouteFor(authentication, req.method, ui.url.pathname) && await handleNodeUIRequest(
    req, res, ui.url, dashDb, ui.staticDir, undefined, ui.metricsCollector, ui.uiToken, memoryManager,
    ui.llmSettings, ui.telemetrySettings, ui.corsOrigin, ui.relayStatsProvider, ui.markMetricsConsumer,
    canAdministerNode(authentication),
  );
  if (!handled) await handleRequest({ ...input, memoryManager });
}
