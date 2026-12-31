import { expect } from 'vitest';

import { handleKaImportFile } from '../src/daemon/routes/knowledge-assets-import.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';
import { ImportFileRouteError, type ExtractionPipelineRegistry, type ExtractionStatusRecord, type FileStore, type ImportFileResult, type MockAgent } from './import-file-test-helpers';

/**
 * Sends one upload through the real import route and returns its 200 answer.
 * Any other answer rejects with an `ImportFileRouteError`. What the route itself
 * throws, which the daemon turns into a 500, is passed on unchanged.
 *
 * The draft can always be replaced here; import-file-over-finished-asset.test.ts
 * has the refusals. However the import ends, it must have let go of the draft:
 * every later change of the asset waits for that.
 */
export async function runImportFileOrchestration(params: {
  agent: MockAgent;
  fileStore: FileStore;
  extractionRegistry: ExtractionPipelineRegistry;
  extractionStatus: Map<string, ExtractionStatusRecord>;
  multipartBody: Buffer;
  boundary: string;
  assertionName: string;
  /** Imports that must see each other's lock share one map. */
  assertionImportLocks?: Map<string, Promise<void>>;
  requestAgentAddress?: string;
  onMemoryGraphChanged?: RequestContext['emitMemoryGraphChanged'];
}): Promise<ImportFileResult> {
  const response = { status: 0, body: '' };
  let heldDrafts = 0;
  const holdReplaceableDraft = async () => {
    heldDrafts++;
    return () => { heldDrafts--; };
  };
  const ctx = {
    req: {
      headers: { 'content-type': `multipart/form-data; boundary=${params.boundary}` },
      __dkgPrebufferedBody: params.multipartBody,
    },
    res: {
      writeHead: (status: number) => { response.status = status; },
      end: (body: string) => { response.body = body; },
    },
    agent: Object.create(params.agent, { publisher: { value: { ...params.agent.publisher, holdReplaceableDraft } } }),
    fileStore: params.fileStore,
    extractionRegistry: params.extractionRegistry,
    extractionStatus: params.extractionStatus,
    assertionImportLocks: params.assertionImportLocks ?? new Map(),
    requestAgentAddress: params.requestAgentAddress ?? params.agent.peerId,
    authentication: requestAuthentication({ kind: 'anonymous', mode: 'disabled' }),
    emitMemoryGraphChanged: params.onMemoryGraphChanged,
  } as unknown as RequestContext;
  await handleKaImportFile(ctx, params.assertionName).finally(() => {
    expect(heldDrafts, 'drafts that the import still holds').toBe(0);
  });
  if (response.status === 0) throw new Error('the import route sent no answer');
  const body = JSON.parse(response.body);
  if (response.status !== 200) throw new ImportFileRouteError(response.status, body);
  return body;
}
