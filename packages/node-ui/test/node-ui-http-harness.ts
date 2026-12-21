import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { handleNodeUIRequest } from '../src/api.js';

/**
 * Boots a real Node `http.Server` whose request handler delegates to
 * `handleNodeUIRequest`. Tests then make real `fetch` calls into it — no
 * fake req/res objects, no mocks of node:http.
 *
 * The handler arguments after the request triple are configured per request
 * via the `configure` callback so each test can supply its own `memoryManager`,
 * `dataDir`, `corsOrigin`, etc.
 */
export function makeHarness() {
  type HandlerArgs = Parameters<typeof handleNodeUIRequest>;
  type Tail = [
    HandlerArgs[3], // db
    HandlerArgs[4], // staticRoot
    HandlerArgs[5], HandlerArgs[6], HandlerArgs[7], HandlerArgs[8], HandlerArgs[9],
    HandlerArgs[10]?, HandlerArgs[11]?, HandlerArgs[12]?, HandlerArgs[13]?, HandlerArgs[14]?,
  ];
  let nextArgs: Tail = [
    {} as any, '.', undefined, undefined, undefined, undefined, undefined,
  ] as Tail;

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    handleNodeUIRequest(req, res, url, ...nextArgs).then((handled) => {
      if (!handled && !res.headersSent) {
        res.statusCode = 404;
        res.end('Not Found');
      }
    }).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(String(err));
      }
    });
  });

  return {
    server,
    listen: (): Promise<number> => new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        resolve(addr.port);
      });
    }),
    close: (): Promise<void> => new Promise((resolve) => server.close(() => resolve())),
    setArgs: (tail: Tail) => { nextArgs = tail; },
  };
}
