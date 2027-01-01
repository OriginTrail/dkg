/**
 * An in-memory Docker for the Blazegraph heap move tests: containers, the
 * journal volumes they share, the networks they are on, the `docker` commands
 * the move sends, and a fetch that answers `/bigdata/status` and `ESTCARD` for
 * the running container that publishes the requested port. Faults are injected
 * per command.
 */
import {
  BLAZEGRAPH_CONTAINER_PORT,
  BLAZEGRAPH_DATA_PATH,
  BLAZEGRAPH_IMAGE,
  BLAZEGRAPH_LOG_MAX_FILE,
  BLAZEGRAPH_LOG_MAX_SIZE,
  type DockerCommandResult,
  type DockerRunner,
} from '../../src/daemon/blazegraph-docker.js';

export const IMAGE_ENV = ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'JAVA_HOME=/usr/lib/jvm/default-jvm',
  'TOMCAT_CATALINA_OPTS=', 'TOMCAT_JAVA_OPTS='];
export const IMAGE_LABELS = { License: 'MIT License' };
const IMAGE_CONFIG = { Env: IMAGE_ENV, Entrypoint: ['/init'], Cmd: null, User: '', WorkingDir: '', Labels: IMAGE_LABELS };

export interface FakeContainer {
  id: string;
  name: string;
  running: boolean;
  /** Whether Blazegraph answers HTTP while the container runs. */
  answers: boolean;
  config: Record<string, unknown> & { Image: string; Env: string[] };
  hostConfig: Record<string, unknown>;
  mounts: Record<string, unknown>[];
  /**
   * The networks it is on, each with its endpoint's settings as Docker 23 shows them; inspect adds what Docker sets
   * for the connection while the container runs.
   */
  networks: Record<string, Record<string, unknown>>;
}

/** The endpoint of a container on Docker's default network, which takes no settings. */
export const BRIDGE_ENDPOINT = { IPAMConfig: null, Links: null, Aliases: null, DriverOpts: null };

const MIB = 2 ** 20;

/** HostConfig fields that Docker fills in itself, as Docker 23 does on a cgroup v2 host. */
const DOCKER_FILLED = {
  Runtime: 'runc', ShmSize: 64 * MIB, IpcMode: 'private', CgroupnsMode: 'private', ConsoleSize: [0, 0],
  MaskedPaths: ['/proc/asound', '/proc/acpi', '/proc/kcore'], ReadonlyPaths: ['/proc/bus', '/proc/fs'],
};

/** The settings `provisionBlazegraphDocker` gave a new container before 10.2.2: no JVM options. */
export function legacyContainer(name: string, port: number, overrides: Partial<FakeContainer> = {}): FakeContainer {
  return {
    id: `${name}-id-0`,
    name,
    running: true,
    answers: true,
    config: {
      Image: BLAZEGRAPH_IMAGE, Env: [...IMAGE_ENV], Entrypoint: ['/init'], Cmd: null, User: '', WorkingDir: '', Labels: { ...IMAGE_LABELS },
      // `docker run -d` does not attach.
      AttachStdin: false, AttachStdout: false, AttachStderr: false,
    },
    hostConfig: {
      RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 },
      LogConfig: { Type: 'local', Config: { 'max-file': BLAZEGRAPH_LOG_MAX_FILE, 'max-size': BLAZEGRAPH_LOG_MAX_SIZE } },
      PortBindings: { [`${BLAZEGRAPH_CONTAINER_PORT}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: String(port) }] },
      NetworkMode: 'default', Memory: 0, MemoryReservation: 0, NanoCpus: 0, CpuShares: 0, CpuQuota: 0, CpuPeriod: 0,
      CpusetCpus: '', PidsLimit: null, AutoRemove: false, Privileged: false, OomKillDisable: null, ...DOCKER_FILLED,
    },
    mounts: [{ Type: 'volume', Name: `${name}-data`, Destination: BLAZEGRAPH_DATA_PATH, Driver: 'local', RW: true }],
    networks: { bridge: { ...BRIDGE_ENDPOINT } },
    ...overrides,
  };
}

type Fault = (args: readonly string[], docker: FakeDocker) => DockerCommandResult | undefined;

export class FakeDocker implements DockerRunner {
  readonly containers: FakeContainer[] = [];
  /** Statements per journal volume. */
  readonly volumes = new Map<string, number>();
  readonly calls: string[][] = [];
  memTotal = 8 * 2 ** 30;
  /** Statements the next container `docker create` makes reports instead of its volume's. */
  newContainerStatements: number | undefined;
  /** Whether a container that `docker create` makes answers HTTP. */
  newContainerAnswers = true;
  /** The image's config as `docker image inspect` prints it. */
  imageConfig: Record<string, unknown> = { ...IMAGE_CONFIG };
  /** What jcmd reports for a container: by default the heap and flags its options set. */
  jvmFlags: ((container: FakeContainer) => string) | undefined;
  /** The runtime `docker info` reports as Docker's default, which `docker create` gives a new container. */
  defaultRuntime = 'runc';
  private faults: Fault[] = [];
  private nextId = 1;

  constructor(...containers: FakeContainer[]) {
    for (const container of containers) this.add(container);
  }

  add(container: FakeContainer, statements = 1234): this {
    this.containers.push(container);
    for (const mount of container.mounts) if (mount.Type === 'volume' && !this.volumes.has(String(mount.Name))) this.volumes.set(String(mount.Name), statements);
    return this;
  }

  /** Answer every command that `fault` returns a result for with that result. */
  fail(fault: Fault): this {
    this.faults.push(fault);
    return this;
  }

  find(nameOrId: string): FakeContainer | undefined {
    return this.containers.find((container) => container.id === nameOrId || container.name === nameOrId);
  }

  /** Commands that changed something, as `docker` argument lists. */
  get changes(): string[][] {
    const reads = new Set(['container', 'image', 'info', 'exec']);
    return this.calls.filter((args) => !reads.has(args[0]));
  }

  async run(args: readonly string[]): Promise<DockerCommandResult> {
    this.calls.push([...args]);
    for (const fault of this.faults) {
      const result = fault(args, this);
      if (result) return result;
    }
    return this.execute(args);
  }

  readonly fetch: typeof globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const container = this.containers.find((candidate) => candidate.running
      && portOf(candidate) === Number(url.port));
    if (!container?.answers) throw new TypeError('fetch failed: connection refused');
    if (url.pathname === '/bigdata/status') return new Response('ok', { status: 200 });
    if (url.pathname.endsWith('/sparql') && url.search === '?ESTCARD&exact=true') {
      const statements = (container as FakeContainer & { statements?: number }).statements
        ?? this.volumes.get(String(container.mounts[0]?.Name)) ?? 0;
      return new Response(`<?xml version="1.0"?><data rangeCount="${statements}" milliseconds="0"/>`, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  private execute(args: readonly string[]): DockerCommandResult {
    const [command, ...rest] = args;
    const target = rest[rest.length - 1];
    switch (command) {
      case 'container': {
        const container = this.find(target);
        return container ? ok(JSON.stringify([inspectJson(container)])) : failed(`Error: No such container: ${target}`);
      }
      case 'image': {
        const image = target.startsWith('sha256:') ? Buffer.from(target.slice('sha256:'.length), 'hex').toString() : target;
        return image === BLAZEGRAPH_IMAGE || image.startsWith('other/')
          ? ok(JSON.stringify([{ Id: imageIdOf(image), Config: this.imageConfig }])) : failed(`Error: No such image: ${target}`);
      }
      case 'info':
        return ok(rest.includes('{{json .DefaultRuntime}}') ? JSON.stringify(this.defaultRuntime) : String(this.memTotal));
      case 'start': case 'stop': {
        const container = this.find(target);
        if (!container) return failed(`Error: No such container: ${target}`);
        if (command === 'start' && !container.running
          && this.containers.some((other) => other !== container && other.running && portOf(other) === portOf(container))) {
          return failed('Error response from daemon: driver failed programming external connectivity: port is already allocated');
        }
        container.running = command === 'start';
        return ok(target);
      }
      case 'rename': {
        const container = this.find(rest[0]);
        if (!container) return failed(`Error response from daemon: No such container: ${rest[0]}`);
        if (container.name === rest[1]) return failed('Error response from daemon: Renaming a container with the same name as its current name');
        if (this.find(rest[1])) return failed(`Error response from daemon: Conflict. The name "/${rest[1]}" is already in use`);
        container.name = rest[1];
        return ok('');
      }
      case 'update': {
        const container = this.find(target);
        if (!container) return failed(`Error: No such container: ${target}`);
        container.hostConfig.RestartPolicy = { Name: rest[1], MaximumRetryCount: 0 };
        return ok(target);
      }
      case 'rm': {
        const container = this.find(target);
        if (!container) return failed(`Error: No such container: ${target}`);
        if (container.running && !rest.includes('-f')) return failed('Error response from daemon: You cannot remove a running container');
        this.containers.splice(this.containers.indexOf(container), 1);
        return ok(target);
      }
      case 'create':
        return this.create(rest);
      case 'network':
        return this.connect(rest);
      case 'exec': {
        const container = this.find(rest[2]);
        if (!container?.running) return failed(`Error: container ${rest[2]} is not running`);
        return ok(`1:\n${this.jvmFlags ? this.jvmFlags(container) : flagsFor(container)}\n`);
      }
      default:
        return failed(`unknown docker command ${command}`);
    }
  }

  private create(rest: readonly string[]): DockerCommandResult {
    const value = (flag: string): string[] => rest.flatMap((arg, index) => (arg === flag ? [rest[index + 1]] : []));
    const name = value('--name')[0];
    if (this.find(name)) return failed(`docker: Error response from daemon: Conflict. The container name "/${name}" is already in use.`, 125);
    const [hostIp, hostPort, containerPort] = value('-p')[0].split(':');
    const source = /source=([^,]+)/u.exec(value('--mount')[0])?.[1] ?? '';
    const env = [...IMAGE_ENV.filter((entry) => !value('-e').some((set) => set.split('=', 1)[0] === entry.split('=', 1)[0])), ...value('-e')];
    const logOptions = Object.fromEntries(value('--log-opt').map((option) => option.split('=') as [string, string]));
    const container: FakeContainer = {
      id: `${name}-id-${this.nextId++}`,
      name,
      running: false,
      answers: this.newContainerAnswers,
      config: {
        Image: rest[rest.length - 1], Env: env, Entrypoint: ['/init'], Cmd: null, User: '', WorkingDir: '', Labels: { ...IMAGE_LABELS },
        ...(value('--health-cmd').length ? { Healthcheck: {
          Test: ['CMD-SHELL', value('--health-cmd')[0]],
          StartPeriod: Number.parseInt(value('--health-start-period')[0], 10) * 60_000_000_000,
        } } : {}),
        // `docker create` sets these for a later `docker start --attach`.
        AttachStdin: false, AttachStdout: true, AttachStderr: true,
      },
      hostConfig: {
        RestartPolicy: { Name: value('--restart')[0], MaximumRetryCount: 0 },
        LogConfig: { Type: value('--log-driver')[0], Config: logOptions },
        PortBindings: { [`${containerPort}/tcp`]: [{ HostIp: hostIp, HostPort: hostPort }] },
        NetworkMode: 'default',
        OomKillDisable: false,
        ...DOCKER_FILLED,
        Runtime: this.defaultRuntime,
      },
      mounts: [{ Type: 'volume', Name: source, Destination: BLAZEGRAPH_DATA_PATH, Driver: 'local', RW: true }],
      networks: { bridge: { ...BRIDGE_ENDPOINT } },
    };
    if (this.newContainerStatements !== undefined) Object.assign(container, { statements: this.newContainerStatements });
    this.containers.push(container);
    if (!this.volumes.has(source)) this.volumes.set(source, 0);
    return ok(`${container.id}\n`);
  }

  /** `docker network connect [options] <network> <container>`, as Docker 23 records it. */
  private connect(rest: readonly string[]): DockerCommandResult {
    if (rest[0] !== 'connect') return failed(`unknown docker network command ${rest[0]}`);
    const [network, target] = rest.slice(-2);
    const options = rest.slice(1, -2);
    const values = (flag: string): string[] => options.flatMap((arg, index) => (arg === flag ? [options[index + 1]] : []));
    const container = this.find(target);
    if (!container) return failed(`Error response from daemon: No such container: ${target}`);
    if (container.networks[network]) return failed(`Error response from daemon: endpoint with name ${container.name} already exists in network ${network}`);
    const [ipv4, ipv6] = [values('--ip')[0], values('--ip6')[0]];
    container.networks[network] = {
      IPAMConfig: {
        ...(ipv4 ? { IPv4Address: ipv4 } : {}),
        ...(ipv6 ? { IPv6Address: ipv6 } : {}),
        ...(values('--link-local-ip').length > 0 ? { LinkLocalIPs: values('--link-local-ip') } : {}),
      },
      Links: values('--link').length > 0 ? values('--link') : null,
      // Docker before 26 adds the container's short ID to its aliases.
      Aliases: [...values('--alias'), container.id.slice(0, 12)],
      DriverOpts: Object.fromEntries(values('--driver-opt').map((option) => [option.split('=', 1)[0], option.slice(option.indexOf('=') + 1)])),
    };
    return ok('');
  }
}

/**
 * The Docker that `runs` runs share: each run's rename of a container to `to` waits until every run has sent one,
 * so all of them pass their checks before any rename, and Docker then gets the renames at once.
 */
export function renamesAtOnce(docker: FakeDocker, runs: number, to: string): DockerRunner {
  let arrived = 0;
  let open!: () => void;
  const all = new Promise<void>((resolve) => { open = resolve; });
  return {
    run: async (args) => {
      if (args[0] === 'rename' && args[2] === to) {
        if (++arrived === runs) open();
        await all;
      }
      return docker.run(args);
    },
  };
}

function portOf(container: FakeContainer): number | undefined {
  const bindings = (container.hostConfig.PortBindings ?? {}) as Record<string, { HostPort: string }[]>;
  const first = Object.values(bindings)[0]?.[0];
  return first ? Number(first.HostPort) : undefined;
}

function inspectJson(container: FakeContainer): Record<string, unknown> {
  return {
    Id: container.id,
    Name: `/${container.name}`,
    Image: imageIdOf(container.config.Image),
    State: { Running: container.running, Status: container.running ? 'running' : 'exited' },
    Config: { Hostname: container.id.slice(0, 12), ...container.config },
    HostConfig: container.hostConfig,
    Mounts: container.mounts,
    NetworkSettings: {
      Networks: Object.fromEntries(Object.entries(container.networks).map(([network, endpoint], index) => [network, {
        ...endpoint,
        // What Docker sets for the connection while the container runs, and clears when it stops.
        NetworkID: container.running ? `${network}-network` : '',
        EndpointID: container.running ? `${container.id}-${network}` : '',
        Gateway: container.running ? `172.${17 + index}.0.1` : '',
        IPAddress: container.running ? String((endpoint.IPAMConfig as { IPv4Address?: string } | null)?.IPv4Address ?? `172.${17 + index}.0.2`) : '',
        IPPrefixLen: container.running ? 16 : 0,
        IPv6Gateway: '',
        GlobalIPv6Address: '',
        GlobalIPv6PrefixLen: 0,
        MacAddress: container.running ? `02:42:ac:${(17 + index).toString(16)}:00:02` : '',
      }])),
    },
  };
}

/** A made-up image ID that names its image, so `docker image inspect` can find the image by either. */
function imageIdOf(image: string): string {
  return `sha256:${Buffer.from(image).toString('hex')}`;
}

/** What jcmd's VM.flags shows for a container's TOMCAT_JAVA_OPTS: G1 rounds the heap up to 2 MiB. */
function flagsFor(container: FakeContainer): string {
  const options = container.config.Env.filter((entry) => entry.startsWith('TOMCAT_JAVA_OPTS=')).pop() ?? '';
  const heapMb = Number(/-Xmx(\d+)m/u.exec(options)?.[1] ?? 2048);
  const maxHeap = Math.ceil(heapMb / 2) * 2 * MIB;
  const exit = options.includes('-XX:+ExitOnOutOfMemoryError') ? ' -XX:+ExitOnOutOfMemoryError' : '';
  return `-XX:CICompilerCount=3${exit} -XX:G1HeapRegionSize=1048576 -XX:MaxHeapSize=${maxHeap} -XX:+UseG1GC`;
}

function ok(stdout: string): DockerCommandResult {
  return { stdout, stderr: '', exitCode: 0 };
}

function failed(stderr: string, exitCode = 1): DockerCommandResult {
  return { stdout: '', stderr, exitCode };
}
