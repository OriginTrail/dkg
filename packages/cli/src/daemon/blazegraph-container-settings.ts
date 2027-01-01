/**
 * The settings DKG gives its Blazegraph container, as data (BlazegraphContainerSettings, from the container spec in
 * blazegraph-docker.ts), and how the settings of a container compare with those of the container DKG would create
 * in its place, as `docker container inspect` shows them, for the heap move (blazegraph-heap-move.ts).
 *
 * Two comparisons share one notion of "the same setting" (sameSetting, on normalized values):
 * - plannedDifferences, before anything changes: the settings DKG's spec and the image decide, Docker's default
 *   runtime, the `docker run` options DKG does not give its container, and the networks, which the move carries over
 *   with `docker network connect` (networkConnectArgs);
 * - settingDifferences, once the new container exists: every field of both containers' Config and HostConfig, and
 *   every network each is on, with all the settings of its endpoint there. A field is the same setting only if it is
 *   equal, or one of the few that Docker fills itself (DOCKER_DEFAULTS, NOT_COMPARED, ENDPOINT_STATE), or the Java
 *   options variable the move changes on purpose.
 * Describing a difference for people is separate, and changes nothing about which containers qualify.
 */
import { isDeepStrictEqual } from 'node:util';
import { BLAZEGRAPH_JAVA_OPTS_VARIABLE } from './blazegraph-jvm.js';

const HEALTH_START_MINUTES = 2;

/**
 * What DKG sets on its Blazegraph container, as data. blazegraphRunArgs writes these settings as `docker run`
 * arguments, and blazegraphInspectedSettings names the fields `docker container inspect` shows them in, so a check
 * of an existing container compares it with the settings DKG creates containers with.
 */
export interface BlazegraphContainerSettings {
  readonly name: string;
  readonly image: string;
  readonly restartPolicy: string;
  readonly healthCommand?: string;
  /** `-p hostIp:hostPort:containerPort` */
  readonly publish: { readonly hostIp: string; readonly hostPort: number; readonly containerPort: number };
  /** `-e`, on top of the image's environment */
  readonly env: Readonly<Record<string, string>>;
  /** `--mount type=volume`: the journal's named volume */
  readonly volume: { readonly source: string; readonly target: string };
  /** `--log-driver` and `--log-opt` */
  readonly log: { readonly driver: string; readonly options: Readonly<Record<string, string>> };
}

/** `docker run -d` arguments that create a container with these settings. */
export function blazegraphRunArgs(settings: BlazegraphContainerSettings): string[] {
  const { publish, volume, log } = settings;
  return [
    'run',
    '-d',
    '--restart', settings.restartPolicy,
    ...(settings.healthCommand ? ['--health-cmd', settings.healthCommand, '--health-start-period', `${HEALTH_START_MINUTES}m`] : []),
    '--name', settings.name,
    '-p', `${publish.hostIp}:${publish.hostPort}:${publish.containerPort}`,
    ...Object.entries(settings.env).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    '--mount', `type=volume,source=${volume.source},target=${volume.target}`,
    '--log-driver', log.driver,
    ...Object.entries(log.options).flatMap(([name, value]) => ['--log-opt', `${name}=${value}`]),
    settings.image,
  ];
}

export function managedHealthcheck(settings: BlazegraphContainerSettings) {
  return settings.healthCommand
    ? { Test: ['CMD-SHELL', settings.healthCommand], StartPeriod: HEALTH_START_MINUTES * 60 * 1_000_000_000 }
    : undefined;
}

/**
 * The fields `docker container inspect` shows these settings in. Every other field of a container created with
 * blazegraphRunArgs has what the image or Docker gives it.
 */
export function blazegraphInspectedSettings(settings: BlazegraphContainerSettings): {
  config: Record<string, unknown>;
  hostConfig: Record<string, unknown>;
} {
  const { publish, volume, log } = settings;
  return {
    config: {
      Image: settings.image,
      ...(settings.healthCommand ? { Healthcheck: managedHealthcheck(settings) } : {}),
      Env: Object.entries(settings.env).map(([key, value]) => `${key}=${value}`),
    },
    hostConfig: {
      RestartPolicy: { Name: settings.restartPolicy, MaximumRetryCount: 0 },
      PortBindings: { [`${publish.containerPort}/tcp`]: [{ HostIp: publish.hostIp, HostPort: String(publish.hostPort) }] },
      Mounts: [{ Type: 'volume', Source: volume.source, Target: volume.target }],
      LogConfig: { Type: log.driver, Config: { ...log.options } },
    },
  };
}

export type SettingsSection = 'Config' | 'HostConfig' | 'Networks';

/**
 * A container's Config and HostConfig, without its host name when that is Docker's default, the start of its ID; and
 * the networks it is on, each with its endpoint's settings there (all fields but ENDPOINT_STATE), without the alias
 * that Docker adds for the container's own short ID.
 */
export interface ContainerSettings {
  readonly Config: Readonly<Record<string, unknown>>;
  readonly HostConfig: Readonly<Record<string, unknown>>;
  readonly Networks: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

/** A setting in which the container being moved differs from what the new container has, or would have. */
export interface SettingDifference {
  readonly section: SettingsSection;
  readonly field: string;
  /** The value in the container being moved. */
  readonly actual: unknown;
  /** The value the new container has, or would have. */
  readonly expected: unknown;
}

/** What plannedDifferences compares a container with. */
export interface PlannedSettings {
  /** The fields DKG's container spec sets (blazegraphInspectedSettings). */
  readonly spec: { readonly config: Record<string, unknown>; readonly hostConfig: Record<string, unknown> };
  /** The image's Config, as `docker image inspect` shows it. */
  readonly image: Record<string, unknown>;
  /** Docker's default runtime on this host, when `docker info` tells it. */
  readonly defaultRuntime: string | undefined;
}

/**
 * Fields of a network endpoint that describe the connection while the container runs: Docker fills them when the
 * container starts, so a container that was just created has none yet. They are the endpoint's and the network's IDs,
 * the container's addresses, gateways and MAC address on the network, and, on newer Docker, DNSNames: the container's
 * name, short ID and aliases. An address the container asked for is a setting, in IPAMConfig.
 */
const ENDPOINT_STATE = new Set(['NetworkID', 'EndpointID', 'Gateway', 'IPAddress', 'IPPrefixLen', 'IPv6Gateway',
  'GlobalIPv6Address', 'GlobalIPv6PrefixLen', 'MacAddress', 'DNSNames']);

export function containerSettings(info: Record<string, unknown>): ContainerSettings {
  const shortId = String(info.Id).slice(0, 12);
  const config = { ...record(info.Config) };
  if (config.Hostname === shortId) delete config.Hostname;
  const networks = Object.entries(record(record(info.NetworkSettings).Networks)).map(([network, endpoint]) => {
    const settings = Object.fromEntries(Object.entries(record(endpoint)).filter(([field]) => !ENDPOINT_STATE.has(field)));
    // Docker before 26 lists the container's short ID among the aliases it has on a network it was connected to.
    if (Array.isArray(settings.Aliases)) settings.Aliases = settings.Aliases.filter((alias) => alias !== shortId);
    return [network, settings] as const;
  });
  return { Config: config, HostConfig: { ...record(info.HostConfig) }, Networks: Object.fromEntries(networks) };
}

/** Fields in which -1 means no limit, as 0 does: Docker shows either for a container without the limit. */
const MINUS_ONE_IS_UNSET = new Set(['MemorySwap', 'MemorySwappiness', 'PidsLimit']);

/**
 * Fields in which 0 or false is a setting of its own, unlike a missing value: swappiness 0 (no swapping), a stop
 * timeout of 0 (no wait before the container is killed), and no init process where Docker's default adds one.
 */
const ZERO_IS_SET = new Set(['MemorySwappiness', 'StopTimeout', 'Init']);

/**
 * Fields whose keys are data, such as label names, ports and log options: a key stays even when its value is empty,
 * as in `ExposedPorts: { "8080/tcp": {} }`. (`Config` and `Options` are LogConfig's and a volume driver's options, and
 * `DriverOpts` a network driver's.)
 */
const KEYED_FIELDS = new Set(['Labels', 'ExposedPorts', 'Volumes', 'PortBindings', 'Sysctls', 'StorageOpt', 'Tmpfs',
  'Annotations', 'Config', 'Options', 'DriverOpts']);

/**
 * A setting as compared: null, '', 0, false, [] and {} mean "not set" and become undefined, at any depth, so a field
 * that Docker leaves out of its output and an empty one are the same; but 0 and false stay in the fields where they
 * are a setting (ZERO_IS_SET). Arrays keep their order, and keyed fields keep their keys.
 */
export function normalizedSetting(value: unknown, field = ''): unknown {
  if ((value === 0 || value === false) && ZERO_IS_SET.has(field)) return value;
  if (value === null || value === undefined || value === '' || value === 0 || value === false) return undefined;
  if (value === -1 && MINUS_ONE_IS_UNSET.has(field)) return undefined;
  if (Array.isArray(value)) return value.length === 0 ? undefined : value.map((item) => normalizedSetting(item));
  if (typeof value === 'object') {
    const keyed = KEYED_FIELDS.has(field);
    const entries = Object.entries(value).flatMap(([key, item]) => {
      const normalized = normalizedSetting(item, keyed ? '' : key);
      return normalized === undefined && !keyed ? [] : [[key, normalized] as const];
    });
    return entries.length === 0 ? undefined : Object.fromEntries(entries);
  }
  return value;
}

/**
 * HostConfig fields that Docker fills from its own defaults, which depend on the host and the Docker version rather
 * than on the container. The values listed for a field are the same setting for Blazegraph, and a missing value is
 * Docker's default too, as older Docker leaves the field out.
 */
const DOCKER_DEFAULTS: Readonly<Record<string, readonly string[]>> = {
  // Docker's default network: the CLI asks for "default", and newer Docker records it as "bridge".
  NetworkMode: ['default', 'bridge'],
  // Docker's default IPC namespace, by version and its default-ipc-mode setting. They differ only in whether another
  // container may join the namespace, which DKG never does.
  IpcMode: ['private', 'shareable'],
  // Docker's default cgroup namespace for the host's cgroup version: private on v2, host on v1.
  CgroupnsMode: ['private', 'host'],
};

/**
 * Fields that are not settings of what runs in the container. Docker derives them from fields that are compared, or
 * uses them only to attach a terminal.
 */
const NOT_COMPARED: Readonly<Record<SettingsSection, ReadonlySet<string>>> = {
  // `docker create` sets these and `docker run -d` clears them; they only matter to `docker start --attach`.
  Config: new Set(['AttachStdin', 'AttachStdout', 'AttachStderr']),
  // Docker's own masks for its version, which Privileged and SecurityOpt switch off, and the size of the terminal
  // that a container with Tty was created from.
  HostConfig: new Set(['MaskedPaths', 'ReadonlyPaths', 'ConsoleSize']),
  Networks: new Set<string>(),
};

/** The environment without the Java options variable, which the move changes on purpose, sorted. */
function environmentWithoutJavaOptions(value: unknown): string[] {
  const prefix = `${BLAZEGRAPH_JAVA_OPTS_VARIABLE}=`;
  return strings(value).filter((entry) => !entry.startsWith(prefix)).sort();
}

function isDockerDefault(value: unknown, defaults: readonly string[]): boolean {
  return normalizedSetting(value) === undefined || (typeof value === 'string' && defaults.includes(value));
}

/**
 * A network's endpoint settings as compared: undefined when the container is not on the network, and {} when it is
 * without settings there, which normalizedSetting alone would also read as undefined.
 */
function endpointSetting(value: unknown): unknown {
  return value === undefined ? undefined : normalizedSetting(value) ?? {};
}

/** Whether two values of a field, or two endpoints on a network (section Networks), are the same setting. */
export function sameSetting(section: SettingsSection, field: string, a: unknown, b: unknown): boolean {
  if (NOT_COMPARED[section].has(field)) return true;
  if (section === 'Networks') return isDeepStrictEqual(endpointSetting(a), endpointSetting(b));
  if (section === 'Config' && field === 'Env') {
    return isDeepStrictEqual(environmentWithoutJavaOptions(a), environmentWithoutJavaOptions(b));
  }
  const defaults = section === 'HostConfig' ? DOCKER_DEFAULTS[field] : undefined;
  if (defaults && isDockerDefault(a, defaults) && isDockerDefault(b, defaults)) return true;
  return isDeepStrictEqual(normalizedSetting(a, field), normalizedSetting(b, field));
}

/** Every setting in which `actual` differs from `expected`: all fields of both, and all networks of both. */
export function settingDifferences(actual: ContainerSettings, expected: ContainerSettings): SettingDifference[] {
  const differences: SettingDifference[] = [];
  for (const section of ['Config', 'HostConfig', 'Networks'] as const) {
    const fields = [...new Set([...Object.keys(actual[section]), ...Object.keys(expected[section])])].sort();
    for (const field of fields) {
      const [a, b] = [actual[section][field], expected[section][field]];
      if (!sameSetting(section, field, a, b)) differences.push({ section, field, actual: a, expected: b });
    }
  }
  return differences;
}

/** Config fields that a container takes from its image unless `docker run` sets them. */
const IMAGE_FIELDS = ['Entrypoint', 'Cmd', 'User', 'WorkingDir', 'Healthcheck'] as const;

/**
 * HostConfig fields of `docker run` and `docker update` options, with the option. Each is empty, zero or false
 * unless someone set it, as Docker fills none of them from its own defaults.
 */
const RUN_OPTIONS: Readonly<Record<string, string>> = {
  Memory: '--memory', MemoryReservation: '--memory-reservation', MemorySwappiness: '--memory-swappiness',
  NanoCpus: '--cpus', CpuShares: '--cpu-shares', CpuQuota: '--cpu-quota', CpuPeriod: '--cpu-period',
  CpuRealtimePeriod: '--cpu-rt-period', CpuRealtimeRuntime: '--cpu-rt-runtime', CpusetCpus: '--cpuset-cpus',
  CpusetMems: '--cpuset-mems', PidsLimit: '--pids-limit', BlkioWeight: '--blkio-weight',
  BlkioWeightDevice: '--blkio-weight-device', BlkioDeviceReadBps: '--device-read-bps',
  BlkioDeviceWriteBps: '--device-write-bps', BlkioDeviceReadIOps: '--device-read-iops',
  BlkioDeviceWriteIOps: '--device-write-iops', Ulimits: '--ulimit', OomKillDisable: '--oom-kill-disable',
  OomScoreAdj: '--oom-score-adj', Privileged: '--privileged', CapAdd: '--cap-add', CapDrop: '--cap-drop',
  SecurityOpt: '--security-opt', ReadonlyRootfs: '--read-only', UsernsMode: '--userns',
  Devices: '--device', DeviceCgroupRules: '--device-cgroup-rule', DeviceRequests: '--gpus',
  GroupAdd: '--group-add', Init: '--init', PidMode: '--pid', UTSMode: '--uts',
  CgroupParent: '--cgroup-parent', Dns: '--dns', DnsOptions: '--dns-option', DnsSearch: '--dns-search',
  ExtraHosts: '--add-host', Links: '--link', PublishAllPorts: '--publish-all',
  VolumesFrom: '--volumes-from', Tmpfs: '--tmpfs', AutoRemove: '--rm',
};

/** The `docker run` option of other fields, for describing a difference. */
const OPTIONS: Readonly<Record<string, string>> = {
  ...RUN_OPTIONS,
  Runtime: '--runtime', ShmSize: '--shm-size', IpcMode: '--ipc', CgroupnsMode: '--cgroupns', NetworkMode: '--network',
  Hostname: '--hostname', Domainname: '--domainname', User: '--user', WorkingDir: '--workdir', Entrypoint: '--entrypoint',
  StopSignal: '--stop-signal', StopTimeout: '--stop-timeout', ExposedPorts: '--expose', Labels: '--label',
  Tty: '--tty', OpenStdin: '--interactive', Binds: '--volume', Mounts: '--mount', PortBindings: '--publish',
  RestartPolicy: '--restart', Sysctls: '--sysctl', StorageOpt: '--storage-opt', VolumeDriver: '--volume-driver',
  Isolation: '--isolation', ContainerIDFile: '--cidfile', Cgroup: '--cgroup', Annotations: '--annotation',
  MacAddress: '--mac-address',
};

/** The network that a container with Docker's default network mode joins, as DKG's container does. */
const DEFAULT_NETWORK = 'bridge';

/** Endpoint fields the move sets with `docker network connect` (connectOptions), and the addresses it sets in IPAMConfig. */
const CONNECT_FIELDS = new Set(['Aliases', 'Links', 'DriverOpts', 'IPAMConfig']);
const CONNECT_ADDRESSES = new Set(['IPv4Address', 'IPv6Address', 'LinkLocalIPs']);

/** `docker network connect` options that give a container these endpoint settings on a network. */
function connectOptions(endpoint: Readonly<Record<string, unknown>>): string[] {
  const addresses = record(endpoint.IPAMConfig);
  const address = (option: string, value: unknown) => (typeof value === 'string' && value !== '' ? [option, value] : []);
  return [
    ...strings(endpoint.Aliases).flatMap((alias) => ['--alias', alias]),
    ...address('--ip', addresses.IPv4Address),
    ...address('--ip6', addresses.IPv6Address),
    ...strings(addresses.LinkLocalIPs).flatMap((ip) => ['--link-local-ip', ip]),
    ...strings(endpoint.Links).flatMap((link) => ['--link', link]),
    ...Object.entries(record(endpoint.DriverOpts)).flatMap(([name, value]) => ['--driver-opt', `${name}=${String(value)}`]),
  ];
}

/**
 * `docker network connect` commands that put `container` on each network of `settings` beside Docker's default one,
 * with its aliases, addresses, links and driver options there.
 */
export function networkConnectArgs(settings: ContainerSettings, container: string): string[][] {
  return Object.entries(settings.Networks).filter(([network]) => network !== DEFAULT_NETWORK)
    .map(([network, endpoint]) => ['network', 'connect', ...connectOptions(endpoint), network, container]);
}

/** The endpoint settings that the move does not carry over with `docker network connect`, such as a gateway priority. */
function unconnectable(endpoint: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const others: Record<string, unknown> = Object.fromEntries(Object.entries(endpoint).filter(([field]) => !CONNECT_FIELDS.has(field)));
  const addresses = Object.entries(record(endpoint.IPAMConfig)).filter(([field]) => !CONNECT_ADDRESSES.has(field));
  if (addresses.length > 0) others.IPAMConfig = Object.fromEntries(addresses);
  return others;
}

/** The endpoint settings `docker network connect` gives a new container on the network: those it sets. */
function connectable(endpoint: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const addresses = Object.entries(record(endpoint.IPAMConfig)).filter(([field]) => CONNECT_ADDRESSES.has(field));
  return {
    ...Object.fromEntries(Object.entries(endpoint).filter(([field]) => CONNECT_FIELDS.has(field) && field !== 'IPAMConfig')),
    IPAMConfig: Object.fromEntries(addresses),
  };
}

/**
 * What a container has that one created from DKG's spec would not, as far as that is known before the new one
 * exists: the settings the spec and the image decide, mounts beside the spec's, Docker's default runtime, the
 * `docker run` options DKG does not give its container, and network settings the move cannot carry over. Other fields
 * depend on Docker's own defaults; the move compares them all with the new container (settingDifferences) before it
 * stops the old one.
 */
export function plannedDifferences(info: Record<string, unknown>, planned: PlannedSettings): SettingDifference[] {
  const { Config: config, HostConfig: host, Networks: networks } = containerSettings(info);
  const { spec, image } = planned;
  const differences: SettingDifference[] = [];
  const check = (section: SettingsSection, field: string, actual: unknown, expected: unknown, same = sameSetting(section, field, actual, expected)) => {
    if (!same) differences.push({ section, field, actual, expected });
  };
  check('Config', 'Image', config.Image, spec.config.Image);
  check('HostConfig', 'RestartPolicy', host.RestartPolicy, spec.hostConfig.RestartPolicy);
  check('HostConfig', 'LogConfig', host.LogConfig, spec.hostConfig.LogConfig, logConfigCovers(host.LogConfig, spec.hostConfig.LogConfig));
  check('HostConfig', 'PortBindings', host.PortBindings, spec.hostConfig.PortBindings);
  check('HostConfig', 'NetworkMode', host.NetworkMode, spec.hostConfig.NetworkMode);
  // The mounts the container has while it exists, including volumes its image declares, which a new container would
  // not get back. Only the spec's own mounts carry over.
  const specMounts = (Array.isArray(spec.hostConfig.Mounts) ? spec.hostConfig.Mounts : []).map(record);
  const otherMounts = (Array.isArray(info.Mounts) ? info.Mounts : []).map(record).filter((mount) => !specMounts.some((wanted) =>
    mount.Type === wanted.Type && mount.Name === wanted.Source && mount.Destination === wanted.Target));
  check('HostConfig', 'Mounts', otherMounts, [], otherMounts.length === 0);
  check('Config', 'Env', config.Env, mergedEnvironment(image.Env, spec.config.Env));
  check('Config', 'Labels', config.Labels, image.Labels);
  for (const field of IMAGE_FIELDS) check('Config', field, config[field], spec.config[field] ?? image[field]);
  check('Config', 'Hostname', config.Hostname, undefined);
  check('Config', 'MacAddress', config.MacAddress, undefined);
  if (planned.defaultRuntime !== undefined && normalizedSetting(host.Runtime) !== undefined) {
    check('HostConfig', 'Runtime', host.Runtime, planned.defaultRuntime);
  }
  for (const field of Object.keys(RUN_OPTIONS)) check('HostConfig', field, host[field], spec.hostConfig[field]);
  // A new container joins Docker's default network, without settings there, and the move connects it to each other
  // network the old one is on, with what `docker network connect` sets (networkConnectArgs).
  for (const network of new Set([DEFAULT_NETWORK, ...Object.keys(networks)])) {
    const endpoint = networks[network];
    check('Networks', network, endpoint, network === DEFAULT_NETWORK ? {} : connectable(endpoint));
  }
  return differences;
}

/** The image's environment with the spec's variables set over it, as Docker merges them. */
function mergedEnvironment(imageEnv: unknown, specEnv: unknown): string[] {
  const merged = new Map(strings(imageEnv).map((entry) => [entry.split('=', 1)[0], entry]));
  for (const entry of strings(specEnv)) merged.set(entry.split('=', 1)[0], entry);
  return [...merged.values()];
}

/**
 * Whether a log configuration has the spec's driver and options. Docker adds its own default log options to a new
 * container's, so other options are left to the comparison with the new container.
 */
function logConfigCovers(actual: unknown, expected: unknown): boolean {
  const [a, b] = [record(actual), record(expected)];
  const options = record(a.Config);
  return a.Type === b.Type && Object.entries(record(b.Config)).every(([name, value]) => options[name] === value);
}

/** A value of a field for people: "none" when it is not set. */
export function shownSetting(value: unknown, field = ''): string {
  if (normalizedSetting(value, field) === undefined) return 'none';
  return typeof value === 'string' || typeof value === 'number' ? String(value) : JSON.stringify(value);
}

/** A network's endpoint settings for people: as `docker network connect` options, and any other field as it is. */
function shownEndpoint(value: unknown): string {
  if (value === undefined) return 'no connection';
  const endpoint = record(normalizedSetting(value));
  const others = Object.entries(unconnectable(endpoint)).flatMap(([field, setting]) => (field === 'IPAMConfig'
    ? Object.entries(record(setting)).map(([address, item]) => `IPAMConfig.${address} ${shownSetting(item, address)}`)
    : [`${field} ${shownSetting(setting, field)}`]));
  const words = [...connectOptions(endpoint), ...others];
  return words.length > 0 ? words.join(' ') : 'no settings';
}

/** A difference that plannedDifferences found, as the refusal lists it. */
export function describePlannedDifference({ section, field, actual, expected }: SettingDifference): string {
  if (section === 'Networks') {
    if (actual === undefined) return `no connection to Docker's default network "${field}", which a new container joins`;
    if (field === DEFAULT_NETWORK) return `network "${field}" with ${shownEndpoint(actual)}, where a new container joins it without settings`;
    return `network "${field}" with ${shownEndpoint(unconnectable(record(actual)))}, which the move does not carry over`;
  }
  switch (field) {
    case 'Image':
      return `image ${String(actual)}, where DKG uses ${String(expected)}`;
    case 'RestartPolicy':
      return `restart policy "${String(record(actual).Name ?? '')}", where DKG uses "${String(record(expected).Name)}"`;
    case 'LogConfig': {
      const [a, b] = [record(actual), record(expected)];
      const wanted = Object.entries(record(b.Config)).map(([name, value]) => `${name}=${String(value)}`).join(', ');
      return `log driver ${String(a.Type)} ${JSON.stringify(a.Config ?? {})}, where DKG uses ${String(b.Type)} with ${wanted}`;
    }
    case 'PortBindings':
      return `published ports ${portBindings(actual).join(', ') || 'none'}, where the node's store is ${portBindings(expected).join(', ')} only`;
    case 'NetworkMode':
      return `network ${String(actual)}, where DKG uses Docker's default`;
    case 'Mounts':
      return `other mounts: ${(Array.isArray(actual) ? actual : []).map(record)
        .map((mount) => `${String(mount.Type)} ${String(mount.Name ?? mount.Source)} at ${String(mount.Destination)}`).join(', ')}`;
    case 'Env': {
      const [a, b] = [environmentWithoutJavaOptions(actual), environmentWithoutJavaOptions(expected)];
      const added = strings(actual).filter((entry) => a.includes(entry) && !b.includes(entry)).map(variableName);
      const lacking = b.filter((entry) => !a.includes(entry)).map(variableName).filter((name) => !added.includes(name));
      return [
        ...(added.length > 0 ? [`environment variables DKG does not set: ${added.join(', ')}`] : []),
        ...(lacking.length > 0 ? [`environment variables of the image that it lacks: ${lacking.join(', ')}`] : []),
      ].join('; ');
    }
    case 'Labels': {
      const [a, b] = [record(actual), record(expected)];
      return `labels: ${[...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => a[key] !== b[key]).join(', ')}`;
    }
    case 'Hostname':
      return `--hostname ${String(actual)}`;
    case 'Runtime':
      return `--runtime ${String(actual)}, where Docker's default here is ${String(expected)}`;
    default:
      if ((IMAGE_FIELDS as readonly string[]).includes(field)) {
        return `${field} ${shownSetting(actual, field)}, where the image has ${shownSetting(expected, field)}`;
      }
      if (actual === true) return OPTIONS[field];
      return actual === false ? `${OPTIONS[field]}=false` : `${OPTIONS[field]} ${shownSetting(actual, field)}`;
  }
}

/** A difference that settingDifferences found: the option that sets the field, or the network, and both values. */
export function describeSettingDifference({ section, field, actual, expected }: SettingDifference): string {
  if (section === 'Networks') {
    return `network "${field}": ${shownEndpoint(actual)}, where the new container has ${shownEndpoint(expected)}`;
  }
  if (section === 'Config' && field === 'Env') {
    const [a, b] = [environmentWithoutJavaOptions(actual), environmentWithoutJavaOptions(expected)];
    const differing = a.filter((entry) => !b.includes(entry)).concat(b.filter((entry) => !a.includes(entry)));
    return `environment variables ${[...new Set(differing.map(variableName))].join(', ')}, which differ in the new container`;
  }
  return `${OPTIONS[field] ?? `${section}.${field}`} ${shownSetting(actual, field)}, where the new container has ${shownSetting(expected, field)}`;
}

function variableName(entry: string): string {
  return entry.split('=', 1)[0];
}

function portBindings(bindings: unknown): string[] {
  const found: string[] = [];
  for (const [containerPort, list] of Object.entries(record(bindings))) {
    for (const binding of Array.isArray(list) ? list.map(record) : []) {
      found.push(`${String(binding.HostIp || '0.0.0.0')}:${String(binding.HostPort)}->${containerPort}`);
    }
  }
  return found;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}
