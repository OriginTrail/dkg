import type { ApiClient } from '../src/api-client.js';
import type { ReadGraphsAnswer, ReadGraphsRequest } from '../src/read-graphs-wire.js';

export function readGraphActions(client: ApiClient): void {
  const status: Promise<ReadGraphsAnswer<'status'>> = client.readGraphs('status', { layer: 'vm' });
  const check: Promise<ReadGraphsAnswer<'check'>> = client.readGraphs('check', { mode: 'sampled' });
  const rebuild: Promise<ReadGraphsAnswer<'rebuild'>> = client.readGraphs('rebuild', { contextGraphId: 'research' });
  const drop: Promise<ReadGraphsAnswer<'drop'>> = client.readGraphs('drop');
  // @ts-expect-error A status action cannot claim the answer of a drop action.
  const wrongAnswer: Promise<ReadGraphsAnswer<'drop'>> = client.readGraphs('status');
  // @ts-expect-error Callers cannot choose an arbitrary answer type.
  client.readGraphs<ReadGraphsAnswer<'drop'>>('status');
  // @ts-expect-error Check mode is not a status filter.
  client.readGraphs('status', { mode: 'sampled' });
  // @ts-expect-error Check acts on all ready graphs, not one selected context graph.
  client.readGraphs('check', { contextGraphId: 'research' });
  const checkRequest: ReadGraphsRequest<'check'> = { mode: 'full' };
  // @ts-expect-error Wrong-action requests remain invalid when passed by variable.
  client.readGraphs('drop', checkRequest);
  // @ts-expect-error Rebuild answers contain marked graphs, not dropped ones.
  const wrongRouteAnswer: ReadGraphsAnswer<'rebuild'> = { removed: [] };
  void [status, check, rebuild, drop, wrongAnswer, wrongRouteAnswer];
}
