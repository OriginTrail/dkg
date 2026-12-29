// One call of a context-graph route over a real HTTP server, for suites that
// give the routes a real agent. The caller is one of the node's agents by its
// address, or the node operator.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleContextGraphRoutes } from '../../src/daemon/routes/context-graph.js';
import type { CatchupTracker } from '../../src/daemon/types.js';
import { requestAuthentication } from './request-authentication.js';

export async function callContextGraphRoute(
  agent: unknown,
  route: 'subscribe' | 'unsubscribe',
  body: Record<string, unknown>,
  { by, onAnswer, ...daemon }: {
    by: 'the operator' | `0x${string}`; catchupTracker?: CatchupTracker; dashDb?: object;
    /** The route gives its answer now, before anything of it is sent. */
    onAnswer?: (status: number) => void;
  },
): Promise<{ status: number; body: any }> {
  const requestAgentAddress = by === 'the operator' ? undefined : by;
  const authentication = requestAuthentication(
    requestAgentAddress === undefined ? { kind: 'nodeOperator' } : { kind: 'agent', agentAddress: requestAgentAddress },
  );
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => typeof res;
    res.writeHead = ((...args: unknown[]) => { onAnswer?.(args[0] as number); return writeHead(...args); }) as typeof res.writeHead;
    void handleContextGraphRoutes({
      req, res, agent, url, path: url.pathname, authentication, requestAgentAddress, config: {}, dashDb: {}, ...daemon,
    } as unknown as Parameters<typeof handleContextGraphRoutes>[0]).catch((error: unknown) => { res.destroy(error as Error); });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/context-graph/${route}`, {
      method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise((resolve) => { server.close(resolve); });
  }
}
