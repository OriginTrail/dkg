import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

/** Whether Blazegraph's status page lists a running request whose text holds `marker`. */
export async function runsOnBlazegraph(sparqlUrl: string, marker: string): Promise<boolean> {
  const status = `${sparqlUrl.replace(/\/namespace\/[^/]+\/sparql\/?$/, '')}/status?showQueries`;
  return (await (await fetch(status)).text()).includes(marker);
}

/** Wait until {@link runsOnBlazegraph} says so. */
export async function untilRunsOnBlazegraph(sparqlUrl: string, marker: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!(await runsOnBlazegraph(sparqlUrl, marker))) {
    if (performance.now() > deadline) throw new Error('The request never showed as running on the server');
    await sleep(20);
  }
}
