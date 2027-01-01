/**
 * Moving the Blazegraph container DKG created onto the bounded heap
 * (daemon/blazegraph-heap-move.ts): which stores and containers qualify, what a
 * dry run shows, the docker commands of a move, one move among runs that start
 * together, the new container connected to the old one's networks and checked
 * against the old one's settings, and the old container put back when a step
 * fails. Docker is the in-memory one of _helpers/fake-blazegraph-docker.ts.
 */
import { describe, expect, it } from 'vitest';
import { BLAZEGRAPH_IMAGE, createBlazegraphContainerSpec } from '../src/daemon/blazegraph-docker.js';
import {
  applyBlazegraphHeapMove,
  blazegraphHeapMoveBackupName,
  managedBlazegraphStore,
  planBlazegraphHeapMove,
  readBlazegraphJavaOptions,
  type BlazegraphHeapMove,
  type BlazegraphHeapMoveDeps,
} from '../src/daemon/blazegraph-heap-move.js';
import {
  BRIDGE_ENDPOINT,
  FakeDocker,
  IMAGE_ENV,
  IMAGE_LABELS,
  legacyContainer,
  renamesAtOnce,
  type FakeContainer,
} from './_helpers/fake-blazegraph-docker.js';

const NAME = 'dkg-blazegraph-node-one';
const BACKUP = blazegraphHeapMoveBackupName(NAME);
const PORT = 9999;
const STORE = { backend: 'blazegraph', options: { url: `http://127.0.0.1:${PORT}/bigdata/namespace/node-one/sparql`, managedByDkg: true } };
const BOUNDED = 'TOMCAT_JAVA_OPTS=-Xmx3277m -XX:+ExitOnOutOfMemoryError';
const CREATE_ARGS = [
  'create', '--restart', 'unless-stopped', '--name', NAME, '-p', `127.0.0.1:${PORT}:8080`,
  '-e', 'TOMCAT_JAVA_OPTS=-Xmx3277m -XX:+ExitOnOutOfMemoryError',
  '--mount', `type=volume,source=${NAME}-data,target=/data`,
  '--log-driver', 'local', '--log-opt', 'max-size=200m', '--log-opt', 'max-file=20', BLAZEGRAPH_IMAGE,
];
/** The old container's endpoint on another network, as Docker 23 shows it: an alias, its short ID, and an address it asked for. */
const MONITORING = { IPAMConfig: { IPv4Address: '192.0.2.10' }, Links: null, Aliases: ['metrics', NAME.slice(0, 12)], DriverOpts: {} };

function deps(docker: FakeDocker, overrides: Partial<BlazegraphHeapMoveDeps> = {}): BlazegraphHeapMoveDeps & { lines: string[] } {
  const lines: string[] = [];
  return {
    docker,
    fetch: docker.fetch,
    env: {},
    totalMemoryBytes: () => 16 * 2 ** 30,
    log: (line) => lines.push(line),
    readyTimeoutMs: 50,
    pollIntervalMs: 1,
    runningNodePid: async () => null,
    lines,
    ...overrides,
  };
}

function withEnv(container: FakeContainer, ...env: string[]): FakeContainer {
  container.config.Env = [...container.config.Env.filter((entry) => !entry.startsWith('TOMCAT_JAVA_OPTS=')), ...env];
  return container;
}

async function plannedMove(docker: FakeDocker, overrides: Partial<BlazegraphHeapMoveDeps> = {}): Promise<BlazegraphHeapMove> {
  const plan = await planBlazegraphHeapMove(STORE, deps(docker, overrides));
  if (plan.outcome !== 'move') throw new Error(`expected a move, got ${plan.outcome}: ${plan.lines.join('\n')}`);
  return plan.move;
}

describe('managedBlazegraphStore', () => {
  it('names the container DKG created for the configured namespace', () => {
    expect(managedBlazegraphStore(STORE)).toEqual({
      containerName: NAME,
      namespace: 'node-one',
      sparqlUrl: 'http://127.0.0.1:9999/bigdata/namespace/node-one/sparql',
      baseUrl: 'http://127.0.0.1:9999',
      port: 9999,
    });
    const encoded = { backend: 'blazegraph', options: { url: 'http://localhost/bigdata/namespace/Bob%27s%20Node/sparql', managedByDkg: true } };
    expect(managedBlazegraphStore(encoded)).toMatchObject({ containerName: 'dkg-blazegraph-bob-s-node', namespace: 'Bob\'s Node', port: 80 });
  });

  it.each([
    ['no store block', undefined, 'store.backend is not set'],
    ['the embedded store', { backend: 'oxigraph-worker' }, 'store.backend is "oxigraph-worker"'],
    ['a Blazegraph run by the operator', { backend: 'blazegraph', options: { url: STORE.options.url, managedByDkg: false } }, 'managedByDkg is not true'],
    ['an endpoint of another shape', { backend: 'blazegraph', options: { url: 'http://127.0.0.1:9999/blazegraph/sparql', managedByDkg: true } }, 'is not the http://127.0.0.1'],
    ['an HTTPS endpoint', { backend: 'blazegraph', options: { url: 'https://127.0.0.1:9999/bigdata/namespace/a/sparql', managedByDkg: true } }, 'is not the http://127.0.0.1'],
    ['no URL', { backend: 'blazegraph', options: { managedByDkg: true } }, 'store.options.url undefined'],
    ['another host', { backend: 'blazegraph', options: { url: 'http://192.0.2.10:9999/bigdata/namespace/a/sparql', managedByDkg: true } }, 'not on this host\'s loopback'],
  ])('refuses %s', (_label, store, words) => {
    const resolved = managedBlazegraphStore(store);
    expect('refusal' in resolved && resolved.refusal).toContain(words);
  });
});

describe('readBlazegraphJavaOptions', () => {
  it.each([
    ['', { exitsOnOutOfMemory: false, others: [] }],
    ['-Xmx3277m -XX:+ExitOnOutOfMemoryError', { heapMb: 3277, exitsOnOutOfMemory: true, others: [] }],
    [' -Xmx8g  ', { heapMb: 8192, exitsOnOutOfMemory: false, others: [] }],
    ['-Xmx4194304K -Xmx512m', { heapMb: 512, exitsOnOutOfMemory: false, others: [] }],
    ['-XX:+ExitOnOutOfMemoryError -XX:-ExitOnOutOfMemoryError', { exitsOnOutOfMemory: false, others: [] }],
    ['-Xms1g -Xmx2g -XX:+HeapDumpOnOutOfMemoryError', { heapMb: 2048, exitsOnOutOfMemory: false, others: ['-Xms1g', '-XX:+HeapDumpOnOutOfMemoryError'] }],
  ])('reads %j', (value, expected) => {
    expect(readBlazegraphJavaOptions(value)).toEqual(expected);
  });
});

describe('planBlazegraphHeapMove', () => {
  it('plans a move for a container created before 10.2.2, changing nothing', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const context = deps(docker);
    const plan = await planBlazegraphHeapMove(STORE, context);
    expect(plan.outcome).toBe('move');
    if (plan.outcome !== 'move') return;
    expect(plan.move).toEqual({
      store: managedBlazegraphStore(STORE), containerId: `${NAME}-id-0`, running: true, heapMb: 3277, createArgs: CREATE_ARGS,
    });
    expect(plan.lines).toEqual([
      `Blazegraph container "${NAME}" (namespace "node-one", http://127.0.0.1:9999):`,
      `  journal: Docker volume "${NAME}-data" at /data`,
      '  Java options: none: the Java VM\'s default heap, and Blazegraph can keep running without answering after it runs out',
      '  statements: 1234',
      'New heap: 3277 MiB (40% of the 8.0 GiB Docker reports, kept within 2–8 GiB), and the container restarts if Blazegraph runs out of it.',
      'With the node stopped, "dkg store blazegraph-heap --apply":',
      '  1. counts its statements',
      `  2. keeps it under another name, which also keeps any other run from moving it: docker rename ${NAME} ${BACKUP}; docker update --restart no ${BACKUP}`,
      '  3. creates the new container on the same volume, port and networks, and checks that it has all the old one\'s settings but the Java options: '
        + `docker create --restart unless-stopped --name ${NAME} `
        + `-p 127.0.0.1:9999:8080 -e 'TOMCAT_JAVA_OPTS=-Xmx3277m -XX:+ExitOnOutOfMemoryError' `
        + `--mount type=volume,source=${NAME}-data,target=/data --log-driver local --log-opt max-size=200m --log-opt max-file=20 ${BLAZEGRAPH_IMAGE}`,
      `  4. stops the old container and starts the new one: docker stop -t 120 ${BACKUP}; docker start ${NAME}`,
      '  5. checks that the new Java VM runs with the heap and the exit flag, and that the statement count is unchanged',
      `  6. removes the old container and its Docker logs, keeping the "${NAME}-data" volume: docker rm ${BACKUP}`,
      'If a check fails, it removes the new container it created and starts the old one again.',
    ]);
    expect(docker.changes).toEqual([]);
    expect(context.lines).toEqual([]);
  });

  it('plans to start a stopped container to count it, and uses DKG_BLAZEGRAPH_HEAP_MB as given', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT, { running: false }));
    const plan = await planBlazegraphHeapMove(STORE, deps(docker, { env: { DKG_BLAZEGRAPH_HEAP_MB: '12288' } }));
    expect(plan.outcome === 'move' && plan.move).toMatchObject({ running: false, heapMb: 12288 });
    expect(plan.lines).toContain('  statements: not counted while the container is stopped');
    expect(plan.lines).toContain('New heap: 12288 MiB (set by DKG_BLAZEGRAPH_HEAP_MB), and the container restarts if Blazegraph runs out of it.');
    expect(plan.lines).toContain('  1. starts the container and counts its statements');
    // The heap is the one asked for, not sized from the memory Docker reports.
    expect(docker.calls.some((args) => args[0] === 'info' && args.includes('{{json .MemTotal}}'))).toBe(false);
  });

  it('shows a count it could not read without stopping the plan', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT, { answers: false }));
    const plan = await planBlazegraphHeapMove(STORE, deps(docker));
    expect(plan.outcome).toBe('move');
    expect(plan.lines).toContain('  statements: not counted (fetch failed: connection refused)');
  });

  it('describes options that set only one of the two', async () => {
    const heapOnly = await planBlazegraphHeapMove(STORE, deps(new FakeDocker(withEnv(legacyContainer(NAME, PORT), 'TOMCAT_JAVA_OPTS=-Xmx8g')), { env: {} }));
    expect(heapOnly.lines).toContain('  Java options: -Xmx8g: Blazegraph can keep running without answering after it runs out of heap');
    expect(heapOnly.lines).toContain('To keep its 8192 MiB heap instead, set DKG_BLAZEGRAPH_HEAP_MB=8192 and run this again.');
    const exitOnly = await planBlazegraphHeapMove(STORE, deps(new FakeDocker(withEnv(legacyContainer(NAME, PORT), 'TOMCAT_JAVA_OPTS=-XX:+ExitOnOutOfMemoryError'))));
    expect(exitOnly.lines).toContain('  Java options: -XX:+ExitOnOutOfMemoryError: the Java VM\'s default heap');
  });

  it('leaves a container that already runs with a bounded heap, unless DKG_BLAZEGRAPH_HEAP_MB asks for another', async () => {
    const docker = new FakeDocker(withEnv(legacyContainer(NAME, PORT), BOUNDED));
    expect(await planBlazegraphHeapMove(STORE, deps(docker))).toEqual({
      outcome: 'bounded',
      lines: [
        `"${NAME}" already runs with a 3277 MiB heap and restarts if Blazegraph runs out of it. Nothing to do.`,
        'To change the heap, set DKG_BLAZEGRAPH_HEAP_MB to a number of MiB and run this again.',
      ],
    });
    expect((await planBlazegraphHeapMove(STORE, deps(docker, { env: { DKG_BLAZEGRAPH_HEAP_MB: '3277' } }))).outcome).toBe('bounded');
    const resize = await planBlazegraphHeapMove(STORE, deps(docker, { env: { DKG_BLAZEGRAPH_HEAP_MB: '6144' } }));
    expect(resize.outcome === 'move' && resize.move.heapMb).toBe(6144);
    expect(resize.lines).toContain('  Java options: -Xmx3277m -XX:+ExitOnOutOfMemoryError: DKG_BLAZEGRAPH_HEAP_MB asks for another heap');
  });

  it('refuses a container that keeps its journal inside itself, with how to back it up', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT, { mounts: [] }));
    const plan = await planBlazegraphHeapMove(STORE, deps(docker));
    expect(plan.outcome).toBe('refused');
    expect(plan.lines[0]).toContain(`does not keep its journal in the "${NAME}-data" volume at /data`);
    expect(plan.lines.join('\n')).toContain(`docker exec ${NAME} find / -name '*.jnl' -not -path '/proc/*'`);
    expect(plan.lines.join('\n')).toContain(`docker stop ${NAME} && docker cp ${NAME}:<journal path> <backup folder> && docker start ${NAME}`);
    expect(docker.changes).toEqual([]);
  });

  it.each<[string, (container: FakeContainer) => void, string]>([
    ['another image', (c) => { c.config.Image = 'other/blazegraph:1'; }, `image other/blazegraph:1, where DKG uses ${BLAZEGRAPH_IMAGE}`],
    ['another restart policy', (c) => { c.hostConfig.RestartPolicy = { Name: 'always', MaximumRetryCount: 0 }; }, 'restart policy "always", where DKG uses "unless-stopped"'],
    ['unbounded logs', (c) => { c.hostConfig.LogConfig = { Type: 'json-file', Config: {} }; }, 'log driver json-file {}, where DKG uses local with max-size=200m, max-file=20'],
    ['a port on every interface', (c) => { c.hostConfig.PortBindings = { '8080/tcp': [{ HostIp: '', HostPort: '9999' }] }; }, 'published ports 0.0.0.0:9999->8080/tcp, where the node\'s store is 127.0.0.1:9999->8080/tcp only'],
    ['another port than the store\'s', (c) => { c.hostConfig.PortBindings = { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '10000' }] }; }, 'published ports 127.0.0.1:10000->8080/tcp, where the node\'s store is 127.0.0.1:9999->8080/tcp only'],
    ['the host network', (c) => { c.hostConfig.NetworkMode = 'host'; }, 'network host, where DKG uses Docker\'s default'],
    ['another mount', (c) => { c.mounts.push({ Type: 'bind', Source: '/srv/extra', Destination: '/extra' }); }, 'other mounts: bind /srv/extra at /extra'],
    ['an added environment variable', (c) => { c.config.Env.push('HTTP_PROXY=http://proxy:3128'); }, 'environment variables DKG does not set: HTTP_PROXY'],
    ['a label', (c) => { c.config.Labels = { License: 'MIT License', 'com.docker.compose.project': 'x' }; }, 'labels: com.docker.compose.project'],
    ['a health check', (c) => { c.config.Healthcheck = { Test: ['CMD', 'true'] }; }, 'Healthcheck {"Test":["CMD","true"]}, where the image has none'],
    ['another user', (c) => { c.config.User = 'root'; }, 'User root, where the image has none'],
    ['a host name', (c) => { c.config.Hostname = 'blazegraph'; }, '--hostname blazegraph'],
    ['another runtime than Docker\'s default', (c) => { c.hostConfig.Runtime = 'runsc'; }, '--runtime runsc, where Docker\'s default here is runc'],
    ['an environment variable of the image removed', (c) => { c.config.Env = c.config.Env.filter((entry) => !entry.startsWith('JAVA_HOME=')); },
      'environment variables of the image that it lacks: JAVA_HOME'],
    ['a label of the image changed', (c) => { c.config.Labels = { License: 'other' }; }, 'labels: License'],
    ['an OOM score', (c) => { c.hostConfig.OomScoreAdj = -1; }, '--oom-score-adj -1'],
    ['a memory limit', (c) => { c.hostConfig.Memory = 4 * 2 ** 30; }, '--memory 4294967296'],
    ['a CPU limit', (c) => { c.hostConfig.NanoCpus = 2e9; }, '--cpus 2000000000'],
    ['an open-file limit', (c) => { c.hostConfig.Ulimits = [{ Name: 'nofile', Soft: 65536, Hard: 65536 }]; }, '--ulimit [{"Name":"nofile","Soft":65536,"Hard":65536}]'],
    ['an added capability', (c) => { c.hostConfig.CapAdd = ['SYS_ADMIN']; }, '--cap-add ["SYS_ADMIN"]'],
    ['a DNS server', (c) => { c.hostConfig.Dns = ['192.0.2.53']; }, '--dns ["192.0.2.53"]'],
    ['an init process', (c) => { c.hostConfig.Init = true; }, '--init'],
    ['removal on stop', (c) => { c.hostConfig.AutoRemove = true; }, '--rm'],
    ['privileges', (c) => { c.hostConfig.Privileged = true; }, '--privileged'],
    ['swappiness 0', (c) => { c.hostConfig.MemorySwappiness = 0; }, '--memory-swappiness 0'],
    ['no init process, asked for', (c) => { c.hostConfig.Init = false; }, '--init=false'],
    ['a MAC address', (c) => { c.config.MacAddress = '02:42:c0:00:02:0a'; }, '--mac-address 02:42:c0:00:02:0a'],
    ['no connection to Docker\'s default network', (c) => { c.networks = { monitoring: { ...MONITORING } }; },
      'no connection to Docker\'s default network "bridge", which a new container joins'],
    ['an alias on Docker\'s default network', (c) => { c.networks.bridge = { ...BRIDGE_ENDPOINT, Aliases: ['store'] }; },
      'network "bridge" with --alias store, where a new container joins it without settings'],
    ['a network setting the move does not carry over', (c) => { c.networks.monitoring = { ...MONITORING, GwPriority: 5 }; },
      'network "monitoring" with GwPriority 5, which the move does not carry over'],
    ['JVM options DKG does not set', (c) => { withEnv(c, 'TOMCAT_JAVA_OPTS=-Xmx4g -Xms4g'); }, 'TOMCAT_JAVA_OPTS options DKG does not set: -Xms4g'],
  ])('refuses a container with %s rather than drop it', async (_label, change, words) => {
    const container = legacyContainer(NAME, PORT);
    change(container);
    const docker = new FakeDocker(container);
    const plan = await planBlazegraphHeapMove(STORE, deps(docker));
    expect(plan.outcome).toBe('refused');
    expect(plan.lines[0]).toBe(`"${NAME}" is not set up the way DKG sets up its container, so a container that DKG creates would drop these:`);
    expect(plan.lines).toContain(`  - ${words}`);
    expect(plan.lines.at(-1)).toContain('Move it by hand instead');
    expect(docker.changes).toEqual([]);
  });

  it('plans the move when Docker leaves empty fields out of the image\'s config, as newer Docker does', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    docker.imageConfig = { Env: [...IMAGE_ENV], Entrypoint: ['/init'], Labels: { ...IMAGE_LABELS } };
    const plan = await planBlazegraphHeapMove(STORE, deps(docker));
    expect(plan.outcome).toBe('move');
  });

  it('plans the move for a container on another runtime when that is Docker\'s default, or Docker does not say', async () => {
    const container = legacyContainer(NAME, PORT);
    container.hostConfig.Runtime = 'runsc';
    const docker = new FakeDocker(container);
    docker.defaultRuntime = 'runsc';
    expect((await planBlazegraphHeapMove(STORE, deps(docker))).outcome).toBe('move');
    // Older Docker has no DefaultRuntime field; the move then compares the runtime with the new container's.
    docker.fail((args) => (args[0] === 'info' && args.includes('{{json .DefaultRuntime}}')
      ? { stdout: '', stderr: 'template: :1:7: executing "" at <.DefaultRuntime>: can\'t evaluate field DefaultRuntime', exitCode: 1 } : undefined));
    docker.defaultRuntime = 'runc';
    expect((await planBlazegraphHeapMove(STORE, deps(docker))).outcome).toBe('move');
  });

  it('plans the move for a container that Docker filled in another way, as Docker does by version and host', async () => {
    const container = legacyContainer(NAME, PORT);
    Object.assign(container.hostConfig, {
      NetworkMode: 'bridge', IpcMode: 'shareable', CgroupnsMode: 'host', MaskedPaths: ['/proc/kcore'], ConsoleSize: [24, 80],
      MemorySwappiness: -1, PidsLimit: 0, Dns: [], Ulimits: null,
    });
    const docker = new FakeDocker(container);
    const move = await plannedMove(docker);
    expect(await applyBlazegraphHeapMove(move, deps(docker))).toBe('moved');
  });

  it('refuses when there is no container of that name', async () => {
    const plan = await planBlazegraphHeapMove(STORE, deps(new FakeDocker()));
    expect(plan).toEqual({
      outcome: 'refused',
      lines: [`There is no container named "${NAME}", the name DKG gives the container of namespace "node-one".`],
    });
  });

  it('refuses while a move is under way or after one stopped part-way, with how to finish it by hand', async () => {
    const aside = legacyContainer(BACKUP, PORT, { id: 'old', running: false, mounts: legacyContainer(NAME, PORT).mounts });
    const alone = await planBlazegraphHeapMove(STORE, deps(new FakeDocker(aside)));
    expect(alone).toEqual({
      outcome: 'refused',
      lines: [
        `A move is under way or stopped part-way: the old container is "${BACKUP}", and there is no "${NAME}".`,
        'If "dkg store blazegraph-heap --apply" is still running, let it finish and run this again; otherwise:',
        `Put the old container back with: docker rename ${BACKUP} ${NAME} && docker update --restart unless-stopped ${NAME} && docker start ${NAME}`,
        'Then run this command again.',
      ],
    });
    const beside = await planBlazegraphHeapMove(STORE, deps(new FakeDocker(aside, withEnv(legacyContainer(NAME, PORT), BOUNDED))));
    expect(beside.outcome).toBe('refused');
    expect(beside.lines).toContain(`If "${NAME}" answers, remove the old one (this keeps the journal volume): docker rm ${BACKUP}`);
  });

  it('refuses an invalid DKG_BLAZEGRAPH_HEAP_MB and a Docker it cannot ask', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const invalid = await planBlazegraphHeapMove(STORE, deps(docker, { env: { DKG_BLAZEGRAPH_HEAP_MB: '6g' } }));
    expect(invalid.lines[0]).toContain('DKG_BLAZEGRAPH_HEAP_MB must be a whole number of MiB above 0');
    expect(docker.calls).toEqual([]);
    const denied = new FakeDocker().fail(() => ({ stdout: '', stderr: 'permission denied while trying to connect to the Docker daemon socket', exitCode: 1 }));
    expect((await planBlazegraphHeapMove(STORE, deps(denied))).lines).toEqual([
      `Could not inspect "${NAME}": docker container inspect ${NAME} failed: permission denied while trying to connect to the Docker daemon socket.`,
    ]);
  });
});

describe('applyBlazegraphHeapMove', () => {
  it('keeps the managed namespace check and startup allowance when recreating a container', async () => {
    const container = legacyContainer(NAME, PORT);
    const command = createBlazegraphContainerSpec(NAME, 'node-one').settings(PORT, '').healthCommand!;
    expect(command).toContain('node-one');
    container.config.Healthcheck = { Test: ['CMD-SHELL', command], StartPeriod: 120_000_000_000 };
    const docker = new FakeDocker(container);
    const move = await plannedMove(docker);
    const index = move.createArgs.indexOf('--health-cmd');
    expect(index).toBeGreaterThan(0);
    expect(move.createArgs.slice(index, index + 4)).toEqual(['--health-cmd', command, '--health-start-period', '2m']);
    expect(await applyBlazegraphHeapMove(move, deps(docker))).toBe('moved');
    expect(docker.changes.find(args => args[0] === 'create')).toEqual(move.createArgs);
  });

  it('recreates the container on its volume with the heap, checks it and removes the old one', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const context = deps(docker);
    const move = await plannedMove(docker);
    const planned = docker.calls.length;
    expect(await applyBlazegraphHeapMove(move, context)).toBe('moved');
    expect(docker.changes).toEqual([
      ['rename', `${NAME}-id-0`, BACKUP],
      ['update', '--restart', 'no', `${NAME}-id-0`],
      CREATE_ARGS,
      ['stop', '-t', '120', `${NAME}-id-0`],
      ['start', `${NAME}-id-1`],
      ['rm', `${NAME}-id-0`],
    ]);
    // The old container's settings are read once this run holds it, and the new one's before the old one stops.
    expect(docker.calls.slice(planned).filter((args) => args[0] !== 'exec').map((args) => `${args[0]} ${args.at(-1)}`)).toEqual([
      `container ${NAME}-id-0`,
      `rename ${BACKUP}`,
      `container ${NAME}-id-0`,
      `update ${NAME}-id-0`,
      `create ${BLAZEGRAPH_IMAGE}`,
      `container ${NAME}-id-1`,
      `stop ${NAME}-id-0`,
      `start ${NAME}-id-1`,
      `rm ${NAME}-id-0`,
    ]);
    expect(docker.calls).toContainEqual(['exec', '-u', 'tomcat', `${NAME}-id-1`, 'sh', '-c', '"$JAVA_HOME/bin/jcmd" org.apache.catalina.startup.Bootstrap VM.flags']);
    expect(docker.containers.map((c) => [c.name, c.running, c.config.Env.at(-1)])).toEqual([[NAME, true, BOUNDED]]);
    expect(context.lines).toEqual([
      `"${NAME}" holds 1234 statements.`,
      `Keeping the old container as "${BACKUP}".`,
      `Creating the new "${NAME}" with a 3277 MiB heap.`,
      'The new container has all the old one\'s settings but the Java options.',
      `Stopping "${BACKUP}" and starting the new "${NAME}".`,
      '  Blazegraph ready after 1 probe(s) (~0s).',
      'The new Java VM runs with a 3278 MiB heap and -XX:+ExitOnOutOfMemoryError.',
      'The new container holds 1234 statements, as the old one did.',
      `Removed the old container; the journal stays in the "${NAME}-data" volume.`,
    ].map((line, index) => (index === 5 ? expect.stringContaining('Blazegraph ready after') : line)));
    // The plan now finds nothing to do.
    expect((await planBlazegraphHeapMove(STORE, deps(docker))).outcome).toBe('bounded');
  });

  it('connects the new container to the old one\'s other networks, with its aliases and address there, before the old one stops', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT, { networks: { bridge: { ...BRIDGE_ENDPOINT }, monitoring: { ...MONITORING } } }));
    const context = deps(docker);
    const plan = await planBlazegraphHeapMove(STORE, context);
    if (plan.outcome !== 'move') throw new Error(plan.lines.join('\n'));
    expect(plan.lines.find((line) => line.startsWith('  3. '))?.endsWith(
      `${BLAZEGRAPH_IMAGE}; docker network connect --alias metrics --ip 192.0.2.10 monitoring ${NAME}`,
    )).toBe(true);
    expect(await applyBlazegraphHeapMove(plan.move, context)).toBe('moved');
    expect(docker.changes.slice(2, 5)).toEqual([
      CREATE_ARGS,
      ['network', 'connect', '--alias', 'metrics', '--ip', '192.0.2.10', 'monitoring', `${NAME}-id-1`],
      ['stop', '-t', '120', `${NAME}-id-0`],
    ]);
    expect(context.lines).toContain('Connecting it to network "monitoring".');
    expect(docker.containers.map((c) => [c.id, c.networks])).toEqual([[`${NAME}-id-1`, { bridge: BRIDGE_ENDPOINT, monitoring: MONITORING }]]);
  });

  it('starts a stopped container to count it first', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT, { running: false }));
    const context = deps(docker);
    expect(await applyBlazegraphHeapMove(await plannedMove(docker), context)).toBe('moved');
    expect(docker.changes[0]).toEqual(['start', `${NAME}-id-0`]);
    expect(context.lines[0]).toBe(`Starting "${NAME}" to count its statements.`);
  });

  it('changes nothing when the node started meanwhile or the old container does not answer', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const move = await plannedMove(docker);
    const started = deps(docker, { runningNodePid: async () => 4321 });
    expect(await applyBlazegraphHeapMove(move, started)).toBe('unchanged');
    expect(started.lines).toEqual(['Nothing was changed: the node is running (PID 4321); stop it first.']);
    docker.containers[0].answers = false;
    const silent = deps(docker);
    expect(await applyBlazegraphHeapMove(move, silent)).toBe('unchanged');
    expect(silent.lines.at(-1)).toMatch(/^Nothing was changed: Blazegraph in "dkg-blazegraph-node-one" does not answer at http:\/\/127\.0\.0\.1:9999\/bigdata\/status after \d+ s\.$/u);
    expect(docker.changes).toEqual([]);
  });

  it('says it started a stopped container that then did not answer', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT, { running: false, answers: false }));
    const context = deps(docker);
    expect(await applyBlazegraphHeapMove(await plannedMove(docker), context)).toBe('unchanged');
    expect(context.lines.at(-1)).toContain(`Nothing was changed, except that "${NAME}" was started: Blazegraph in`);
  });

  it.each<[string, (docker: FakeDocker) => void, string]>([
    ['the new container is created but cannot start', (docker) => {
      // Another container took the port meanwhile: Docker keeps the new container, created and stopped.
      docker.fail((args) => (args[0] === 'start' && args[1] === `${NAME}-id-1`
        ? { stdout: '', stderr: 'port is already allocated', exitCode: 1 } : undefined));
    }, 'docker start exited 1: port is already allocated'],
    ['docker create prints no container id', (docker) => {
      docker.fail((args) => (args[0] === 'create' ? { stdout: '\n', stderr: '', exitCode: 0 } : undefined));
    }, 'docker create printed no container id'],
    ['docker create fails', (docker) => {
      docker.fail((args) => (args[0] === 'create' ? { stdout: '', stderr: 'no space left on device', exitCode: 125 } : undefined));
    }, 'docker create exited 125: no space left on device'],
    ['the new container never answers', (docker) => { docker.newContainerAnswers = false; }, `Blazegraph in "${NAME}" does not answer at http://127.0.0.1:9999/bigdata/status after 0 s`],
    ['the new Java VM lacks the exit flag', (docker) => { docker.jvmFlags = () => '-XX:MaxHeapSize=3436183552'; }, 'the new Java VM runs with MaxHeapSize=3436183552 and without -XX:+ExitOnOutOfMemoryError, not with a 3277 MiB heap and the exit flag'],
    ['the new Java VM has another heap', (docker) => { docker.jvmFlags = () => '-XX:+ExitOnOutOfMemoryError -XX:MaxHeapSize=2147483648'; }, 'the new Java VM runs with MaxHeapSize=2147483648 and -XX:+ExitOnOutOfMemoryError, not with a 3277 MiB heap and the exit flag'],
    ['jcmd fails', (docker) => { docker.fail((args) => (args[0] === 'exec' ? { stdout: '', stderr: 'jcmd: not found', exitCode: 127 } : undefined)); }, 'docker exec exited 127: jcmd: not found'],
    ['the statement count differs', (docker) => { docker.newContainerStatements = 1000; }, 'the new container holds 1000 statements, the old one held 1234'],
    ['docker update fails', (docker) => { docker.fail((args) => (args[0] === 'update' && args[2] === 'no' ? { stdout: '', stderr: 'update refused', exitCode: 1 } : undefined)); }, 'docker update exited 1: update refused'],
    ['docker stop fails', (docker) => { docker.fail((args) => (args[0] === 'stop' ? { stdout: '', stderr: 'timeout', exitCode: 1 } : undefined)); }, 'docker stop exited 1: timeout'],
    ['docker network connect fails', (docker) => {
      docker.containers[0].networks.monitoring = { ...MONITORING };
      docker.fail((args) => (args[0] === 'network' ? { stdout: '', stderr: 'Error response from daemon: network monitoring not found', exitCode: 1 } : undefined));
    }, 'docker network exited 1: Error response from daemon: network monitoring not found'],
  ])('puts the old container back when %s', async (_label, inject, why) => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const context = deps(docker);
    const move = await plannedMove(docker);
    inject(docker);
    expect(await applyBlazegraphHeapMove(move, context)).toBe('restored');
    expect(context.lines.join('\n')).toContain(`The move did not finish: ${why}`);
    expect(context.lines.at(-1)).toBe(`The old container runs again as "${NAME}", with 1234 statements and its old Java options.`);
    expect(docker.containers.map((c) => ({ id: c.id, name: c.name, running: c.running, restart: c.hostConfig.RestartPolicy })))
      .toEqual([{ id: `${NAME}-id-0`, name: NAME, running: true, restart: { Name: 'unless-stopped', MaximumRetryCount: 0 } }]);
  });

  it.each<[string, (docker: FakeDocker) => void, string]>([
    ['Docker gives a new container another runtime than the old one has', (docker) => { docker.defaultRuntime = 'runsc'; },
      '--runtime runc, where the new container has runsc'],
    ['the old container has another shared memory size than Docker gives a new one', (docker) => { docker.containers[0].hostConfig.ShmSize = 2 ** 30; },
      '--shm-size 1073741824, where the new container has 67108864'],
    ['the old container has a setting this version of DKG does not know', (docker) => { docker.containers[0].hostConfig.CpuBurst = 5; },
      'HostConfig.CpuBurst 5, where the new container has none'],
    ['the old container has a setting changed since the plan', (docker) => { docker.containers[0].hostConfig.Memory = 2 ** 30; },
      '--memory 1073741824, where the new container has none'],
    ['the old container has swappiness 0 since the plan, which Docker shows apart from no setting', (docker) => {
      docker.containers[0].hostConfig.MemorySwappiness = 0;
    }, '--memory-swappiness 0, where the new container has none'],
    ['the old container joined a network since the plan with a setting the move does not carry over', (docker) => {
      docker.containers[0].networks.monitoring = { ...MONITORING, GwPriority: 5 };
    }, 'network "monitoring": --alias metrics --ip 192.0.2.10 GwPriority 5, where the new container has --alias metrics --ip 192.0.2.10'],
    ['the old container left Docker\'s default network since the plan', (docker) => { delete docker.containers[0].networks.bridge; },
      'network "bridge": no connection, where the new container has no settings'],
  ])('leaves the old container running and puts it back when %s', async (_label, inject, why) => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const context = deps(docker);
    const move = await plannedMove(docker);
    inject(docker);
    expect(await applyBlazegraphHeapMove(move, context)).toBe('restored');
    expect(context.lines.join('\n')).toContain(`The move did not finish: the new container does not have all the old one's settings: ${why}. `);
    expect(docker.calls.some((args) => args[0] === 'stop' || args[0] === 'start')).toBe(false);
    expect(docker.changes.slice(-3)).toEqual([
      ['rm', '-f', `${NAME}-id-1`],
      ['update', '--restart', 'unless-stopped', `${NAME}-id-0`],
      ['rename', `${NAME}-id-0`, NAME],
    ]);
    expect(docker.containers.map((c) => [c.id, c.name, c.running])).toEqual([[`${NAME}-id-0`, NAME, true]]);
  });

  it('says how to put the old container back when it cannot', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const context = deps(docker);
    const move = await plannedMove(docker);
    docker.newContainerStatements = 1;
    docker.fail((args) => (args[0] === 'rename' && args[2] === NAME ? { stdout: '', stderr: 'rename refused', exitCode: 1 } : undefined));
    expect(await applyBlazegraphHeapMove(move, context)).toBe('failed');
    expect(context.lines.slice(-2)).toEqual([
      'Could not put the old container back: docker rename exited 1: rename refused.',
      `The journal is in the "${NAME}-data" volume. To put the old container back by hand, run: `
        + `docker rename ${BACKUP} ${NAME} && docker update --restart unless-stopped ${NAME} && docker start ${NAME}`,
    ]);
    // It got everything back but its name, which it gets last.
    expect(docker.find(BACKUP)).toMatchObject({ id: `${NAME}-id-0`, running: true, hostConfig: { RestartPolicy: { Name: 'unless-stopped' } } });
  });

  it('changes nothing when the container is not the one the plan was made for', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const context = deps(docker);
    const move = await plannedMove(docker);
    // Another run moved it meanwhile: the planned container is gone, and a new one has the name.
    docker.containers.splice(0, 1, withEnv(legacyContainer(NAME, PORT, { id: 'other-run' }), BOUNDED));
    expect(await applyBlazegraphHeapMove(move, context)).toBe('unchanged');
    expect(context.lines).toEqual([`Nothing was changed: "${NAME}" is not the container the plan was made for any more; run the command again.`]);
    expect(docker.changes).toEqual([]);
  });

  it('never removes a container it did not create, even when it cannot put the old one back', async () => {
    // While this run stops the old container, someone else removes it and the new one, and creates their own. This
    // run's stop then fails, and its rollback must leave their container be.
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const context = deps(docker);
    const move = await plannedMove(docker);
    docker.fail((args, self) => {
      if (args[0] !== 'stop') return undefined;
      self.containers.splice(0, self.containers.length, withEnv(legacyContainer(NAME, PORT, { id: 'other-run' }), BOUNDED));
      return { stdout: '', stderr: `Error response from daemon: No such container: ${NAME}-id-0`, exitCode: 1 };
    });
    expect(await applyBlazegraphHeapMove(move, context)).toBe('failed');
    expect(context.lines.slice(-3)).toEqual([
      `The move did not finish: docker stop exited 1: Error response from daemon: No such container: ${NAME}-id-0. Putting the old container back.`,
      `Could not put the old container back: "${NAME}" is container other-run, which this run did not create, so it is left as it is.`,
      `The journal is in the "${NAME}-data" volume. The old container is gone. Run "dkg store blazegraph-heap" to see what runs as "${NAME}" now.`,
    ]);
    expect(docker.containers.map((c) => [c.id, c.name, c.running])).toEqual([['other-run', NAME, true]]);
    expect(docker.calls.filter((args) => args[0] === 'rm')).toEqual([]);
  });

  it('says which two containers to choose from when another one took the name during its rollback', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const context = deps(docker);
    const move = await plannedMove(docker);
    docker.newContainerStatements = 1;
    // While this run removes the container it created, someone else creates one with the name.
    docker.fail((args, self) => {
      if (args[0] !== 'rm' || args[1] !== '-f') return undefined;
      self.containers.splice(self.containers.findIndex((c) => c.id === args[2]), 1, legacyContainer(NAME, PORT, { id: 'someone-else', running: false }));
      return { stdout: `${args[2]}\n`, stderr: '', exitCode: 0 };
    });
    expect(await applyBlazegraphHeapMove(move, context)).toBe('failed');
    expect(context.lines.slice(-2)).toEqual([
      `Could not put the old container back: docker rename exited 1: Error response from daemon: Conflict. The name "/${NAME}" is already in use.`,
      `The journal is in the "${NAME}-data" volume. The old container is "${BACKUP}", and "${NAME}" is container someone-else, `
        + 'which this run did not create. Decide which of the two to keep before you start the node.',
    ]);
  });

  it('finishes the move when only the old container cannot be removed', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const context = deps(docker);
    const move = await plannedMove(docker);
    docker.fail((args) => (args[0] === 'rm' ? { stdout: '', stderr: 'device busy', exitCode: 1 } : undefined));
    expect(await applyBlazegraphHeapMove(move, context)).toBe('moved');
    expect(context.lines.at(-1)).toBe(`The move is done, but the old container could not be removed (docker rm exited 1: device busy). Remove it with: docker rm ${BACKUP}`);
  });
});

describe('one move at a time', () => {
  it('lets exactly one of three runs that start together move the container, and the other two change nothing', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const move = await plannedMove(docker);
    const shared = renamesAtOnce(docker, 3, BACKUP);
    const runs = [1, 2, 3].map(() => deps(docker, { docker: shared }));
    const outcomes = await Promise.all(runs.map((run) => applyBlazegraphHeapMove(move, run)));
    expect([...outcomes].sort()).toEqual(['moved', 'unchanged', 'unchanged']);
    for (const run of runs.filter((_, index) => outcomes[index] === 'unchanged')) {
      expect(run.lines.at(-1)).toBe('Nothing was changed: docker rename exited 1: Error response from daemon: Renaming a container with the same '
        + `name as its current name. Another "dkg store blazegraph-heap --apply" may be moving "${NAME}"; run "dkg store blazegraph-heap" to see where it stands.`);
    }
    expect(docker.calls.filter((args) => args[0] === 'rename')).toEqual(Array.from({ length: 3 }, () => ['rename', `${NAME}-id-0`, BACKUP]));
    expect(docker.calls.filter((args) => args[0] === 'create')).toHaveLength(1);
    expect(docker.calls.filter((args) => args[0] === 'rm')).toEqual([['rm', `${NAME}-id-0`]]);
    expect(docker.containers.map((c) => [c.id, c.name, c.running, c.config.Env.at(-1)])).toEqual([[`${NAME}-id-1`, NAME, true, BOUNDED]]);
  });

  it('keeps the others out while the run that got the container puts it back', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const move = await plannedMove(docker);
    docker.newContainerStatements = 1;
    const shared = renamesAtOnce(docker, 3, BACKUP);
    const outcomes = await Promise.all([1, 2, 3].map(() => applyBlazegraphHeapMove(move, deps(docker, { docker: shared }))));
    expect([...outcomes].sort()).toEqual(['restored', 'unchanged', 'unchanged']);
    expect(docker.calls.filter((args) => args[0] === 'create')).toHaveLength(1);
    expect(docker.containers.map((c) => ({ id: c.id, name: c.name, running: c.running, restart: c.hostConfig.RestartPolicy })))
      .toEqual([{ id: `${NAME}-id-0`, name: NAME, running: true, restart: { Name: 'unless-stopped', MaximumRetryCount: 0 } }]);
  });

  it('changes nothing when the container is gone by the time it renames it, as after another run\'s move', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const context = deps(docker);
    const move = await plannedMove(docker);
    // Another run removed the old container between this run's checks and its rename.
    docker.fail((args, self) => {
      if (args[0] !== 'rename') return undefined;
      self.containers.splice(0, self.containers.length, withEnv(legacyContainer(NAME, PORT, { id: 'other-run' }), BOUNDED));
      return undefined;
    });
    expect(await applyBlazegraphHeapMove(move, context)).toBe('unchanged');
    expect(context.lines.at(-1)).toBe(`Nothing was changed: docker rename exited 1: Error response from daemon: No such container: ${NAME}-id-0. `
      + `Another "dkg store blazegraph-heap --apply" may be moving "${NAME}"; run "dkg store blazegraph-heap" to see where it stands.`);
    expect(docker.changes).toEqual([['rename', `${NAME}-id-0`, BACKUP]]);
    expect(docker.containers.map((c) => [c.id, c.name, c.running])).toEqual([['other-run', NAME, true]]);
  });

  it('moves the container again when it renames it after another run put it back', async () => {
    const docker = new FakeDocker(legacyContainer(NAME, PORT));
    const move = await plannedMove(docker);
    docker.newContainerStatements = 1;
    expect(await applyBlazegraphHeapMove(move, deps(docker))).toBe('restored');
    docker.newContainerStatements = undefined;
    // The same plan, from a run that passed its checks before the first one renamed the container.
    expect(await applyBlazegraphHeapMove(move, deps(docker))).toBe('moved');
    expect(docker.containers.map((c) => [c.name, c.running, c.config.Env.at(-1)])).toEqual([[NAME, true, BOUNDED]]);
  });
});
