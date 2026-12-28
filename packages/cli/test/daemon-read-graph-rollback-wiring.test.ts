import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveShutdownPolicy } from '../src/daemon/shutdown-policy.js';
import { QueryConfigError } from '../src/read-graphs-config.js';
import { daemonWiringMocks as mocks, installDaemonLifecycleWiringFixture, runDaemonInner } from './helpers/daemon-lifecycle-wiring.js';

describe('daemon rollback recognition before store creation', () => {
  const fixture = installDaemonLifecycleWiringFixture();
  it('refuses kept read graphs before contacting or creating a store, with an off control', async () => {
    await writeFile(join(fixture.tempHome!, 'previous-version'), '10.0.27');
    await expect(runDaemonInner(true, {
      name: 'read-graph-rollback', networkConfig: 'mainnet-gnosis', listenPort: 0, nodeRole: 'edge',
      query: { readGraphs: 'build' },
      store: { backend: 'blazegraph', options: { url: 'http://127.0.0.1:9999/blazegraph/sparql' } },
    } as never, Date.now(), resolveShutdownPolicy(undefined))).rejects.toBeInstanceOf(QueryConfigError);
    expect(mocks.agentCreate).not.toHaveBeenCalled();
    expect(mocks.checkExternalStoreReachable).not.toHaveBeenCalled();
    await fixture.captureCreateArg({ nodeRole: 'edge', query: { readGraphs: 'off' } });
  });
});
