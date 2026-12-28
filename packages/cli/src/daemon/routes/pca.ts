// SPDX-License-Identifier: Apache-2.0
import type { RequestContext } from './context.js';
import { pcaRouteContext, PCA_RPC_PROXY_PATH } from './pca-route-helpers.js';
import {
  listPcaAccounts,
  createPcaAccount,
  registerPcaAgent,
  deregisterPcaAgent,
  fundPcaAccount,
  settlePcaAccount,
  setPcaPrimaryNode,
  lookupPcaAgent,
  listPcaAgents,
  listRelatedPcaAccounts,
  listPcaDesignatableNodes,
  getPcaContracts,
  proxyPcaRpc,
  getPcaAccount,
} from './pca-route-handlers.js';

/** Exact routes intentionally precede the generic account-id route. */
export async function handlePcaRoutes(ctx: RequestContext): Promise<void> {
  const { req, path } = ctx;
  if (!path.startsWith('/api/pca')) return;
  const context = pcaRouteContext(ctx);
  if (req.method === 'GET' && path === '/api/pca') return listPcaAccounts(context);
  if (req.method === 'POST' && path === '/api/pca') return createPcaAccount(context);
  if (req.method === 'POST' && /^\/api\/pca\/[^/]+\/agent$/.test(path)) return registerPcaAgent(context);
  if (req.method === 'DELETE' && /^\/api\/pca\/[^/]+\/agent\/[^/]+$/.test(path)) return deregisterPcaAgent(context);
  if (req.method === 'POST' && /^\/api\/pca\/[^/]+\/funds$/.test(path)) return fundPcaAccount(context);
  if (req.method === 'POST' && /^\/api\/pca\/[^/]+\/settle$/.test(path)) return settlePcaAccount(context);
  if (req.method === 'POST' && /^\/api\/pca\/[^/]+\/primary-node$/.test(path)) return setPcaPrimaryNode(context);
  if (req.method === 'GET' && /^\/api\/pca\/agent\/[^/]+$/.test(path)) return lookupPcaAgent(context);
  if (req.method === 'GET' && /^\/api\/pca\/[^/]+\/agents$/.test(path)) return listPcaAgents(context);
  if (req.method === 'GET' && path === '/api/pca/mine') return listRelatedPcaAccounts(context);
  if (req.method === 'GET' && path === '/api/pca/designatable-nodes') return listPcaDesignatableNodes(context);
  if (req.method === 'GET' && path === '/api/pca/contracts') return getPcaContracts(context);
  if (req.method === 'POST' && path === PCA_RPC_PROXY_PATH) return proxyPcaRpc(context);
  if (req.method === 'GET' && /^\/api\/pca\/[^/]+$/.test(path)) return getPcaAccount(context);
}
