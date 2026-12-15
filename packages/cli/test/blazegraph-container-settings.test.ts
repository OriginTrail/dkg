/**
 * The settings of DKG's Blazegraph container as data, and how two containers' settings compare
 * (daemon/blazegraph-container-settings.ts): the `docker run` arguments they make, the fields Docker shows them in,
 * the fields Docker fills in itself, and every other field, which must be equal.
 * The containers are shaped as `docker container inspect` shows them on Docker 23.
 */
import { describe, expect, it } from 'vitest';
import {
  blazegraphInspectedSettings,
  blazegraphRunArgs,
  containerSettings,
  describePlannedDifference,
  describeSettingDifference,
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
  return container;
}

function changed(container: Record<string, unknown>, section: 'Config' | 'HostConfig', fields: Record<string, unknown>): Record<string, unknown> {
  Object.assign(container[section] as Record<string, unknown>, fields);
  return container;
}

describe('blazegraphRunArgs', () => {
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
    expect(containerSettings({ Id: 'x' })).toEqual({ Config: {}, HostConfig: {} });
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

  it('names a set option alone when it is a switch, and with its value otherwise', () => {
    const container = changed(runContainer(), 'HostConfig', { Privileged: true, CpusetCpus: '0-1' });
    expect(plannedDifferences(container, planned('runc')).map(describePlannedDifference)).toEqual(['--cpuset-cpus 0-1', '--privileged']);
  });
});
