/**
 * The settings DKG gives its Blazegraph container, as data (BlazegraphContainerSettings, from the container spec in
 * blazegraph-docker.ts), and how the settings of a container compare with those of the container DKG would create
 * in its place, as `docker container inspect` shows them, for the heap move (blazegraph-heap-move.ts).
 *
 * Two comparisons share one notion of "the same setting" (sameSetting, on normalized values):
 * - plannedDifferences, before anything changes: the settings DKG's spec and the image decide, Docker's default
 *   runtime, and the `docker run` options DKG does not give its container;
 * - settingDifferences, once the new container exists: every field of both containers' Config and HostConfig.
 *   A field is the same setting only if it is equal, or one of the few that Docker fills itself (DOCKER_DEFAULTS,
 *   NOT_COMPARED), or the Java options variable the move changes on purpose.
 * Describing a difference for people is separate, and changes nothing about which containers qualify.
 */
import { isDeepStrictEqual } from 'node:util';
import { BLAZEGRAPH_JAVA_OPTS_VARIABLE } from './blazegraph-jvm.js';

/**
 * What DKG sets on its Blazegraph container, as data. blazegraphRunArgs writes these settings as `docker run`
 * arguments, and blazegraphInspectedSettings names the fields `docker container inspect` shows them in, so a check
 * of an existing container compares it with the settings DKG creates containers with.
 */
export interface BlazegraphContainerSettings {
  readonly name: string;
  readonly image: string;
  readonly restartPolicy: string;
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
    '--name', settings.name,
    '-p', `${publish.hostIp}:${publish.hostPort}:${publish.containerPort}`,
    ...Object.entries(settings.env).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
    '--mount', `type=volume,source=${volume.source},target=${volume.target}`,
    '--log-driver', log.driver,
    ...Object.entries(log.options).flatMap(([name, value]) => ['--log-opt', `${name}=${value}`]),
    settings.image,
  ];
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

export type SettingsSection = 'Config' | 'HostConfig';

/** A container's Config and HostConfig, without its host name when that is Docker's default, the start of its ID. */
export interface ContainerSettings {
  readonly Config: Readonly<Record<string, unknown>>;
  readonly HostConfig: Readonly<Record<string, unknown>>;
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

export function containerSettings(info: Record<string, unknown>): ContainerSettings {
  const config = { ...record(info.Config) };
  if (config.Hostname === String(info.Id).slice(0, 12)) delete config.Hostname;
  return { Config: config, HostConfig: { ...record(info.HostConfig) } };
}

/** Fields in which -1 means no limit, as 0 does: Docker shows either for a container without the limit. */
const MINUS_ONE_IS_UNSET = new Set(['MemorySwap', 'MemorySwappiness', 'PidsLimit']);

/**
 * Fields whose keys are data, such as label names, ports and log options: a key stays even when its value is empty,
 * as in `ExposedPorts: { "8080/tcp": {} }`. (`Config` and `Options` are LogConfig's and a volume driver's options.)
 */
const KEYED_FIELDS = new Set(['Labels', 'ExposedPorts', 'Volumes', 'PortBindings', 'Sysctls', 'StorageOpt', 'Tmpfs',
  'Annotations', 'Config', 'Options']);

/**
 * A setting as compared: null, '', 0, false, [] and {} mean "not set" and become undefined, at any depth, so a field
 * that Docker leaves out of its output and an empty one are the same. Arrays keep their order, and keyed fields keep
 * their keys.
 */
export function normalizedSetting(value: unknown, field = ''): unknown {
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
};

/** The environment without the Java options variable, which the move changes on purpose, sorted. */
function environmentWithoutJavaOptions(value: unknown): string[] {
  const prefix = `${BLAZEGRAPH_JAVA_OPTS_VARIABLE}=`;
  return strings(value).filter((entry) => !entry.startsWith(prefix)).sort();
}

function isDockerDefault(value: unknown, defaults: readonly string[]): boolean {
  return normalizedSetting(value) === undefined || (typeof value === 'string' && defaults.includes(value));
}

/** Whether two values of a field are the same setting. */
export function sameSetting(section: SettingsSection, field: string, a: unknown, b: unknown): boolean {
  if (NOT_COMPARED[section].has(field)) return true;
  if (section === 'Config' && field === 'Env') {
    return isDeepStrictEqual(environmentWithoutJavaOptions(a), environmentWithoutJavaOptions(b));
  }
  const defaults = section === 'HostConfig' ? DOCKER_DEFAULTS[field] : undefined;
  if (defaults && isDockerDefault(a, defaults) && isDockerDefault(b, defaults)) return true;
  return isDeepStrictEqual(normalizedSetting(a, field), normalizedSetting(b, field));
}

/** Every setting in which `actual` differs from `expected`: all fields of both, in both sections. */
export function settingDifferences(actual: ContainerSettings, expected: ContainerSettings): SettingDifference[] {
  const differences: SettingDifference[] = [];
  for (const section of ['Config', 'HostConfig'] as const) {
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

/**
 * What a container has that one created from DKG's spec would not, as far as that is known before the new one
 * exists: the settings the spec and the image decide, mounts beside the spec's, Docker's default runtime, and the
 * `docker run` options DKG does not give its container. Other fields depend on Docker's own defaults; the move
 * compares them all with the new container (settingDifferences) before it stops the old one.
 */
export function plannedDifferences(info: Record<string, unknown>, planned: PlannedSettings): SettingDifference[] {
  const { Config: config, HostConfig: host } = containerSettings(info);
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
  for (const field of IMAGE_FIELDS) check('Config', field, config[field], image[field]);
  check('Config', 'Hostname', config.Hostname, undefined);
  if (planned.defaultRuntime !== undefined && normalizedSetting(host.Runtime) !== undefined) {
    check('HostConfig', 'Runtime', host.Runtime, planned.defaultRuntime);
  }
  for (const field of Object.keys(RUN_OPTIONS)) check('HostConfig', field, host[field], spec.hostConfig[field]);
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

/** A difference that plannedDifferences found, as the refusal lists it. */
export function describePlannedDifference({ field, actual, expected }: SettingDifference): string {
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
      return actual === true ? OPTIONS[field] : `${OPTIONS[field]} ${shownSetting(actual, field)}`;
  }
}

/** A difference that settingDifferences found: the option that sets the field, and both values. */
export function describeSettingDifference({ section, field, actual, expected }: SettingDifference): string {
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
