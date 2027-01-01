/**
 * The settings of DKG's Blazegraph container as data, and how two containers' settings compare
 * (daemon/blazegraph-container-settings.ts): the `docker run` arguments they make, the fields Docker shows them in,
 * the fields Docker fills in itself, every other field, which must be equal, and the networks a container is on.
 * The containers are shaped as `docker container inspect` shows them on Docker 23.
 */
import { describe, expect, it } from 'vitest';
import {
  blazegraphInspectedSettings,
  blazegraphRunArgs,
  containerSettings,
  describePlannedDifference,
  describeSettingDifference,
  networkConnectArgs,
  normalizedSetting,
  plannedDifferences,
  sameSetting,
  settingDifferences,
} from '../src/daemon/blazegraph-container-settings.js';
import { BLAZEGRAPH_IMAGE, createBlazegraphContainerSpec } from '../src/daemon/blazegraph-docker.js';

const NAME = 'dkg-blazegraph-node-one';
const OPTIONS = '-Xmx3277m -XX:+ExitOnOutOfMemoryError';
const IMAGE_ENV = ['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'JAVA_HOME=/usr/lib/jvm/default-jvm',
  'TOMCAT_CATALINA_OPTS=', 'TOMCAT_JAVA_OPTS='];
const IMAGE_LABELS = { License: 'MIT License', 'org.opencontainers.image.source': 'https://example.org/image' };
const spec = createBlazegraphContainerSpec(NAME);

/** A network endpoint while its container runs, as Docker 23 shows it: what Docker set for the connection, and `settings`. */
function runningEndpoint(network: string, settings: Record<string, unknown>): Record<string, unknown> {
  return {
    IPAMConfig: null, Links: null, Aliases: null, NetworkID: `${network}-network-id`, EndpointID: `${network}-endpoint-of-a`,
    Gateway: '172.17.0.1', IPAddress: '172.17.0.2', IPPrefixLen: 16, IPv6Gateway: '', GlobalIPv6Address: '', GlobalIPv6PrefixLen: 0,
    MacAddress: '02:42:ac:11:00:02', DriverOpts: null, ...settings,
  };
}

/** A network endpoint of a container that was just created: nothing set for the connection yet. */
function createdEndpoint(settings: Record<string, unknown>): Record<string, unknown> {
  return {
    IPAMConfig: null, Links: null, Aliases: null, NetworkID: '', EndpointID: '', Gateway: '', IPAddress: '', IPPrefixLen: 0,
    IPv6Gateway: '', GlobalIPv6Address: '', GlobalIPv6PrefixLen: 0, MacAddress: '', DriverOpts: null, ...settings,
  };
}

/** A container as `docker run -d` with the spec's arguments makes it, before 10.2.2: without Java options. */
function runContainer(): Record<string, unknown> {
  return {
    Id: 'aaaaaaaaaaaa0000',
    Name: `/${NAME}`,
    Config: {
      Hostname: 'aaaaaaaaaaaa', Domainname: '', User: '', AttachStdin: false, AttachStdout: false, AttachStderr: false,
      ExposedPorts: { '8080/tcp': {} }, Tty: false, OpenStdin: false, StdinOnce: false, Env: [...IMAGE_ENV], Cmd: null,
      Image: BLAZEGRAPH_IMAGE, Volumes: null, WorkingDir: '/opt/tomcat', Entrypoint: ['/init'], OnBuild: null, Labels: { ...IMAGE_LABELS },
    },
    HostConfig: {
      Binds: null, ContainerIDFile: '', LogConfig: { Type: 'local', Config: { 'max-file': '20', 'max-size': '200m' } },
      NetworkMode: 'default', PortBindings: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '9999' }] },
      RestartPolicy: { Name: 'unless-stopped', MaximumRetryCount: 0 }, AutoRemove: false, VolumeDriver: '', VolumesFrom: null,
      ConsoleSize: [0, 0], CapAdd: null, CapDrop: null, CgroupnsMode: 'private', Dns: [], DnsOptions: [], DnsSearch: [],
      ExtraHosts: null, GroupAdd: null, IpcMode: 'private', Cgroup: '', Links: null, OomScoreAdj: 0, PidMode: '', Privileged: false,
      PublishAllPorts: false, ReadonlyRootfs: false, SecurityOpt: null, UTSMode: '', UsernsMode: '', ShmSize: 67108864, Runtime: 'runc',
      Isolation: '', CpuShares: 0, Memory: 0, NanoCpus: 0, CgroupParent: '', BlkioWeight: 0, BlkioWeightDevice: [],
      BlkioDeviceReadBps: [], BlkioDeviceWriteBps: [], BlkioDeviceReadIOps: [], BlkioDeviceWriteIOps: [], CpuPeriod: 0, CpuQuota: 0,
      CpuRealtimePeriod: 0, CpuRealtimeRuntime: 0, CpusetCpus: '', CpusetMems: '', Devices: [], DeviceCgroupRules: null,
      DeviceRequests: null, MemoryReservation: 0, MemorySwap: 0, MemorySwappiness: null, OomKillDisable: null, PidsLimit: null,
      Ulimits: null, CpuCount: 0, CpuPercent: 0, IOMaximumIOps: 0, IOMaximumBandwidth: 0,
      Mounts: [{ Type: 'volume', Source: `${NAME}-data`, Target: '/data' }],
      MaskedPaths: ['/proc/asound', '/proc/acpi', '/proc/kcore', '/proc/keys', '/sys/firmware'],
      ReadonlyPaths: ['/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger'],
    },
    Mounts: [{ Type: 'volume', Name: `${NAME}-data`, Source: `/var/lib/docker/volumes/${NAME}-data/_data`, Destination: '/data', RW: true }],
    NetworkSettings: { Networks: { bridge: runningEndpoint('bridge', {}) } },
  };
}

/** The container `docker create` makes in its place: the Java options set, and what `docker create` sets beside. */
function createdContainer(): Record<string, unknown> {
  const container = runContainer();
  const config = container.Config as Record<string, unknown>;
  const host = container.HostConfig as Record<string, unknown>;
  container.Id = 'bbbbbbbbbbbb1111';
  Object.assign(config, {
    Hostname: 'bbbbbbbbbbbb', AttachStdout: true, AttachStderr: true,
    Env: [`TOMCAT_JAVA_OPTS=${OPTIONS}`, ...IMAGE_ENV.filter((entry) => !entry.startsWith('TOMCAT_JAVA_OPTS='))],
  });
  host.OomKillDisable = false;
  container.NetworkSettings = { Networks: { bridge: createdEndpoint({}) } };
  return container;
}

function changed(container: Record<string, unknown>, section: 'Config' | 'HostConfig', fields: Record<string, unknown>): Record<string, unknown> {
  Object.assign(container[section] as Record<string, unknown>, fields);
  return container;
}

/** The container on `network` too, with that endpoint. */
function onNetwork(container: Record<string, unknown>, network: string, endpoint: Record<string, unknown>): Record<string, unknown> {
  const { Networks: networks } = container.NetworkSettings as { Networks: Record<string, unknown> };
  networks[network] = endpoint;
  return container;
}

/** The old container's endpoint on a network it was connected to with an alias and an address, and the new one's. */
const MONITORING = { IPAMConfig: { IPv4Address: '192.0.2.10' }, DriverOpts: {} };
const oldOnMonitoring = () => onNetwork(runContainer(), 'monitoring', runningEndpoint('monitoring', {
  ...MONITORING, Aliases: ['metrics', 'aaaaaaaaaaaa'], IPAddress: '192.0.2.10', Gateway: '192.0.2.1', IPPrefixLen: 24, MacAddress: '02:42:c0:00:02:0a',
}));
const newOnMonitoring = () => onNetwork(createdContainer(), 'monitoring', createdEndpoint({ ...MONITORING, Aliases: ['metrics', 'bbbbbbbbbbbb'] }));

describe('blazegraphRunArgs', () => {
  it('checks the managed namespace through an exact named-graph lookup and preserves the probe on a move', () => {
    const managed = createBlazegraphContainerSpec(NAME, 'my space');
    const settings = managed.settings(9999, OPTIONS);
    const args = managed.dockerRunArgs(9999, OPTIONS);
    const cmd = args[args.indexOf('--health-cmd') + 1];
    expect(cmd).toContain('/bigdata/namespace/my%20space/sparql');
    expect(cmd).toContain('GRAPH <urn:dkg:store-meta>');
    expect(cmd).toContain('--max-time 8');
    expect(blazegraphInspectedSettings(settings).config.Healthcheck).toEqual({
      Test: ['CMD-SHELL', cmd], StartPeriod: 120_000_000_000,
    });
    expect(spec.dockerRunArgs(9999, OPTIONS)).not.toContain('--health-cmd');
  });
  it('writes the spec\'s settings as the docker run arguments the provisioner sends', () => {
    const settings = spec.settings(9999, OPTIONS);
    expect(blazegraphRunArgs(settings)).toEqual([
      'run', '-d', '--restart', 'unless-stopped', '--name', NAME, '-p', '127.0.0.1:9999:8080', '-e', `TOMCAT_JAVA_OPTS=${OPTIONS}`,
      '--mount', `type=volume,source=${NAME}-data,target=/data`, '--log-driver', 'local',
      '--log-opt', 'max-size=200m', '--log-opt', 'max-file=20', BLAZEGRAPH_IMAGE,
    ]);
    expect(spec.dockerRunArgs(9999, OPTIONS)).toEqual(blazegraphRunArgs(settings));
    expect(spec.mountSpec).toBe(`type=volume,source=${settings.volume.source},target=${settings.volume.target}`);
  });
});

describe('blazegraphInspectedSettings', () => {
  it('names the fields in which docker container inspect shows the spec\'s settings', () => {
    const inspected = blazegraphInspectedSettings(spec.settings(9999, OPTIONS));
    const container = createdContainer();
    for (const [field, value] of Object.entries(inspected.hostConfig)) {
      expect(sameSetting('HostConfig', field, (container.HostConfig as Record<string, unknown>)[field], value), field).toBe(true);
    }
    expect((container.Config as Record<string, unknown>).Image).toBe(inspected.config.Image);
    expect((container.Config as Record<string, unknown>).Env).toEqual(expect.arrayContaining(inspected.config.Env as string[]));
  });
});

describe('normalizedSetting', () => {
  it.each<[unknown, string, unknown]>([
    [null, '', undefined], ['', '', undefined], [0, '', undefined], [false, '', undefined], [[], '', undefined], [{}, '', undefined],
    [-1, 'MemorySwappiness', undefined], [-1, 'PidsLimit', undefined], [-1, 'MemorySwap', undefined], [-1, 'OomScoreAdj', -1],
    // Where 0 or false is a setting of its own: no swapping, no wait before a stop is forced, no init process.
    [0, 'MemorySwappiness', 0], [0, 'StopTimeout', 0], [false, 'Init', false], [false, 'OomKillDisable', undefined],
    [{ 'com.example.mtu': '' }, 'DriverOpts', { 'com.example.mtu': undefined }],
    [{ Name: 'no', MaximumRetryCount: 0 }, 'RestartPolicy', { Name: 'no' }],
    [{ Type: 'local', Config: {} }, 'LogConfig', { Type: 'local' }],
    [[{ HostIp: '', HostPort: '9999' }], '', [{ HostPort: '9999' }]],
    // Keys of these fields are data: an exposed port or a label without a value is still set.
    [{ '8080/tcp': {} }, 'ExposedPorts', { '8080/tcp': undefined }],
    [{ empty: '' }, 'Labels', { empty: undefined }],
    [{ 'max-file': '20', compress: '' }, 'Config', { 'max-file': '20', compress: undefined }],
    [{ Test: ['CMD', 'true'], Interval: 0 }, 'Healthcheck', { Test: ['CMD', 'true'] }],
  ])('reads %j in %s as %j', (value, field, expected) => {
    expect(normalizedSetting(value, field)).toEqual(expected);
  });
});

describe('containerSettings', () => {
  it('leaves out the host name Docker gives a container, and keeps one that was set', () => {
    expect(containerSettings(runContainer()).Config).not.toHaveProperty('Hostname');
    const named = changed(runContainer(), 'Config', { Hostname: 'blazegraph' });
    expect(containerSettings(named).Config.Hostname).toBe('blazegraph');
    expect(containerSettings({ Id: 'x' })).toEqual({ Config: {}, HostConfig: {}, Networks: {} });
  });

  it('keeps each network\'s endpoint settings, without what Docker sets while the container runs or the alias of its own short ID', () => {
    expect(containerSettings(oldOnMonitoring()).Networks).toEqual({
      bridge: { IPAMConfig: null, Links: null, Aliases: null, DriverOpts: null },
      monitoring: { IPAMConfig: { IPv4Address: '192.0.2.10' }, Links: null, Aliases: ['metrics'], DriverOpts: {} },
    });
  });
});

describe('settingDifferences', () => {
  it('finds none between a container from docker run -d and the one docker create makes in its place', () => {
    expect(settingDifferences(containerSettings(runContainer()), containerSettings(createdContainer()))).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ['Docker\'s default network by another name', { NetworkMode: 'bridge' }],
    ['the default IPC namespace of older Docker', { IpcMode: 'shareable' }],
    ['the cgroup namespace of a cgroup v1 host', { CgroupnsMode: 'host' }],
    ['no cgroup namespace field, as before Docker 20.10', { CgroupnsMode: undefined }],
    ['other masked paths and a console size', { MaskedPaths: ['/proc/kcore'], ReadonlyPaths: [], ConsoleSize: [24, 80] }],
    ['unlimited swappiness and processes written as -1', { MemorySwappiness: -1, PidsLimit: -1, MemorySwap: -1 }],
    ['empty lists written as null', { Dns: null, BlkioWeightDevice: null, Devices: null }],
    ['fields that newer Docker leaves out', { KernelMemory: 0, KernelMemoryTCP: 0, Annotations: null }],
  ])('finds none for %s', (_label, fields) => {
    const old = changed(runContainer(), 'HostConfig', fields);
    expect(settingDifferences(containerSettings(old), containerSettings(createdContainer()))).toEqual([]);
  });

  it.each<[string, 'Config' | 'HostConfig', Record<string, unknown>, string]>([
    ['another runtime', 'HostConfig', { Runtime: 'runsc' }, '--runtime runsc, where the new container has runc'],
    ['another shared memory size', 'HostConfig', { ShmSize: 2 ** 30 }, '--shm-size 1073741824, where the new container has 67108864'],
    ['the host network', 'HostConfig', { NetworkMode: 'host' }, '--network host, where the new container has default'],
    ['the host IPC namespace', 'HostConfig', { IpcMode: 'host' }, '--ipc host, where the new container has private'],
    ['an OOM score', 'HostConfig', { OomScoreAdj: -1 }, '--oom-score-adj -1, where the new container has none'],
    ['a setting this version does not know', 'HostConfig', { CpuBurst: 5 }, 'HostConfig.CpuBurst 5, where the new container has none'],
    ['a sysctl', 'HostConfig', { Sysctls: { 'net.core.somaxconn': '1024' } }, '--sysctl {"net.core.somaxconn":"1024"}, where the new container has none'],
    ['a bind mount', 'HostConfig', { Binds: ['/srv/x:/x'] }, '--volume ["/srv/x:/x"], where the new container has none'],
    ['another exposed port', 'Config', { ExposedPorts: { '8080/tcp': {}, '9090/tcp': {} } },
      '--expose {"8080/tcp":{},"9090/tcp":{}}, where the new container has {"8080/tcp":{}}'],
    ['a host name', 'Config', { Hostname: 'blazegraph' }, '--hostname blazegraph, where the new container has none'],
    ['a stop signal', 'Config', { StopSignal: 'SIGINT' }, '--stop-signal SIGINT, where the new container has none'],
    ['swappiness 0', 'HostConfig', { MemorySwappiness: 0 }, '--memory-swappiness 0, where the new container has none'],
    ['a stop timeout of 0', 'Config', { StopTimeout: 0 }, '--stop-timeout 0, where the new container has none'],
    ['no init process, asked for', 'HostConfig', { Init: false }, '--init false, where the new container has none'],
    ['an added environment variable', 'Config', { Env: [...IMAGE_ENV, 'HTTP_PROXY=http://192.0.2.1:3128'] },
      'environment variables HTTP_PROXY, which differ in the new container'],
  ])('finds %s', (_label, section, fields, description) => {
    const old = changed(runContainer(), section, fields);
    const differences = settingDifferences(containerSettings(old), containerSettings(createdContainer()));
    expect(differences.map(describeSettingDifference)).toEqual([description]);
    expect(differences[0].section).toBe(section);
  });

  it('compares the new container\'s fields that the old one lacks', () => {
    const created = changed(createdContainer(), 'HostConfig', { Init: true });
    expect(settingDifferences(containerSettings(runContainer()), containerSettings(created))).toEqual([
      { section: 'HostConfig', field: 'Init', actual: undefined, expected: true },
    ]);
  });

  it('compares every network of both containers with its endpoint settings, apart from what Docker sets while one runs', () => {
    expect(settingDifferences(containerSettings(oldOnMonitoring()), containerSettings(newOnMonitoring()))).toEqual([]);
    const listed = (old: Record<string, unknown>, created: Record<string, unknown>) =>
      settingDifferences(containerSettings(old), containerSettings(created)).map(describeSettingDifference);
    expect(listed(oldOnMonitoring(), createdContainer())).toEqual([
      'network "monitoring": --alias metrics --ip 192.0.2.10, where the new container has no connection',
    ]);
    expect(listed(oldOnMonitoring(), onNetwork(createdContainer(), 'monitoring', createdEndpoint({ Aliases: ['metrics'] })))).toEqual([
      'network "monitoring": --alias metrics --ip 192.0.2.10, where the new container has --alias metrics',
    ]);
    // On a network without settings is not the same as not on it.
    expect(listed(onNetwork(runContainer(), 'monitoring', runningEndpoint('monitoring', {})), createdContainer())).toEqual([
      'network "monitoring": no settings, where the new container has no connection',
    ]);
    // A field this version does not know is compared too.
    expect(listed(onNetwork(oldOnMonitoring(), 'monitoring', runningEndpoint('monitoring', { ...MONITORING, Aliases: ['metrics'], GwPriority: 5 })),
      newOnMonitoring())).toEqual(['network "monitoring": --alias metrics --ip 192.0.2.10 GwPriority 5, where the new container has --alias metrics --ip 192.0.2.10']);
  });

  it('ignores only the Java options among the environment variables, in any order', () => {
    expect(sameSetting('Config', 'Env', ['A=1', 'TOMCAT_JAVA_OPTS=', 'B=2'], ['TOMCAT_JAVA_OPTS=-Xmx1g', 'B=2', 'A=1'])).toBe(true);
    expect(sameSetting('Config', 'Env', ['A=1'], ['A=2'])).toBe(false);
  });
});

describe('plannedDifferences', () => {
  const planned = (defaultRuntime: string | undefined) => ({
    spec: blazegraphInspectedSettings(spec.settings(9999, '')),
    image: { Env: IMAGE_ENV, Entrypoint: ['/init'], WorkingDir: '/opt/tomcat', Labels: IMAGE_LABELS },
    defaultRuntime,
  });

  it('finds none for a container from the spec, and leaves what depends on Docker to the new container', () => {
    expect(plannedDifferences(runContainer(), planned('runc'))).toEqual([]);
    // Docker adds its own default log options, and a default shared memory size of its own.
    const container = changed(runContainer(), 'HostConfig', {
      LogConfig: { Type: 'local', Config: { 'max-file': '20', 'max-size': '200m', compress: 'false' } }, ShmSize: 2 ** 30,
    });
    expect(plannedDifferences(container, planned('runc'))).toEqual([]);
  });

  it('compares the runtime with Docker\'s default only when Docker tells it and the container shows one', () => {
    const container = changed(runContainer(), 'HostConfig', { Runtime: 'runsc' });
    expect(plannedDifferences(container, planned('runc')).map(describePlannedDifference)).toEqual(['--runtime runsc, where Docker\'s default here is runc']);
    expect(plannedDifferences(container, planned(undefined))).toEqual([]);
    expect(plannedDifferences(changed(runContainer(), 'HostConfig', { Runtime: '' }), planned('runc'))).toEqual([]);
  });

  it('carries other networks over with what docker network connect sets, and lists what it does not', () => {
    expect(plannedDifferences(oldOnMonitoring(), planned('runc'))).toEqual([]);
    const listed = (container: Record<string, unknown>) => plannedDifferences(container, planned('runc')).map(describePlannedDifference);
    expect(listed(onNetwork(runContainer(), 'monitoring', runningEndpoint('monitoring', { ...MONITORING, GwPriority: 5, IPAMConfig: { IPv4Address: '192.0.2.10', Other: 'x' } }))))
      .toEqual(['network "monitoring" with GwPriority 5 IPAMConfig.Other x, which the move does not carry over']);
    const offBridge = runContainer();
    offBridge.NetworkSettings = { Networks: { monitoring: runningEndpoint('monitoring', MONITORING) } };
    expect(listed(offBridge)).toEqual(['no connection to Docker\'s default network "bridge", which a new container joins']);
    expect(listed(onNetwork(runContainer(), 'bridge', runningEndpoint('bridge', { Aliases: ['store'] }))))
      .toEqual(['network "bridge" with --alias store, where a new container joins it without settings']);
  });

  it('lists a MAC address and explicit zero values as settings', () => {
    const container = changed(changed(runContainer(), 'Config', { MacAddress: '02:42:c0:00:02:0a' }), 'HostConfig', { MemorySwappiness: 0, Init: false });
    expect(plannedDifferences(container, planned('runc')).map(describePlannedDifference))
      .toEqual(['--mac-address 02:42:c0:00:02:0a', '--memory-swappiness 0', '--init=false']);
  });

  it('names a set option alone when it is a switch, and with its value otherwise', () => {
    const container = changed(runContainer(), 'HostConfig', { Privileged: true, CpusetCpus: '0-1' });
    expect(plannedDifferences(container, planned('runc')).map(describePlannedDifference)).toEqual(['--cpuset-cpus 0-1', '--privileged']);
  });
});

describe('networkConnectArgs', () => {
  it('connects a container to each network but Docker\'s default one, with what docker network connect sets there', () => {
    const container = onNetwork(runContainer(), 'monitoring', runningEndpoint('monitoring', {
      IPAMConfig: { IPv4Address: '192.0.2.10', IPv6Address: '2001:db8::10', LinkLocalIPs: ['169.254.0.10'] },
      Links: ['metrics-agent:agent'], Aliases: ['metrics', 'aaaaaaaaaaaa'], DriverOpts: { 'com.example.mtu': '1400' },
    }));
    expect(networkConnectArgs(containerSettings(container), NAME)).toEqual([[
      'network', 'connect', '--alias', 'metrics', '--ip', '192.0.2.10', '--ip6', '2001:db8::10', '--link-local-ip', '169.254.0.10',
      '--link', 'metrics-agent:agent', '--driver-opt', 'com.example.mtu=1400', 'monitoring', NAME,
    ]]);
    expect(networkConnectArgs(containerSettings(runContainer()), NAME)).toEqual([]);
  });
});
