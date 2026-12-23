import { invoke_tool } from '@origintrail-official/dkg-graph-computer/program';
import binding from '../binding.json' with { type: 'json' };
import type { SearchRequest, SearchResponse } from '../contracts.ts';

/** binding.json is included in the exact source bundle and therefore in service identity. */
export async function run(request: SearchRequest): Promise<SearchResponse> {
  if (request.expectedManifestDigest !== binding.manifestDigest) throw new Error('MANIFEST_NOT_APPROVED');
  return (await invoke_tool(binding.tool, request)) as SearchResponse;
}
