import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// devnet.sh keeps one copy of the managed Oxigraph server binary for every node home, so a
// `clean` + `start` does not download it from GitHub once per node. These tests source the
// real script and call its helpers against temp folders; no node is started.
const devnetSh = join(import.meta.dirname, '../../scripts/devnet.sh');
const BINARY = 'oxigraph-v0.5.8';

describe('devnet.sh keeps the managed Oxigraph binary for every node home', () => {
  let root: string;
  let devnetDir: string;
  let keptDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'devnet-oxigraph-cache-'));
    devnetDir = join(root, 'devnet');
    keptDir = join(root, 'kept');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const home = (n: number) => join(devnetDir, `node${n}`);
  const binaryDir = (n: number) => join(home(n), 'oxigraph');

  function node(n: number, store: Record<string, unknown>): void {
    mkdirSync(home(n), { recursive: true });
    writeFileSync(join(home(n), 'config.json'), JSON.stringify({ nodeRole: 'core', store }, null, 2));
  }

  const managedNode = (n: number) => node(n, { backend: 'oxigraph-server', options: { port: 7900 + n } });

  function put(dir: string, name: string, bytes: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), bytes, { mode: 0o755 });
  }

  const read = (dir: string, name: string) => readFileSync(join(dir, name), 'utf8');

  function run(body: string, kept: string = keptDir) {
    const result = spawnSync('bash', ['-c', `DEVNET_SOURCE_ONLY=1 source "${devnetSh}"; ${body}`], {
      env: { ...process.env, DEVNET_DIR: devnetDir, DEVNET_OXIGRAPH_CACHE_DIR: kept },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  }

  it('copies the kept binary into a managed node home that lacks it, and leaves a home\'s own copy alone', () => {
    put(keptDir, BINARY, 'kept');
    managedNode(1);
    managedNode(2);
    put(binaryDir(2), BINARY, 'own');

    const out = run('seed_node_oxigraph_cache 1; seed_node_oxigraph_cache 2');

    expect(read(binaryDir(1), BINARY)).toBe('kept');
    expect(statSync(join(binaryDir(1), BINARY)).mode & 0o100).toBe(0o100);
    expect(read(binaryDir(2), BINARY)).toBe('own');
    expect(out).toContain(`Node 1: copied ${BINARY}`);
    expect(out).not.toContain('Node 2: copied');
  });

  it('does not copy an unfinished download or touch homes whose node runs another store or names its own cache folder', () => {
    put(keptDir, BINARY, 'kept');
    put(keptDir, `${BINARY}.4242.tmp`, 'partial');
    managedNode(1);
    node(3, { backend: 'blazegraph', options: { url: 'http://127.0.0.1:9999/blazegraph/namespace/n3/sparql' } });
    node(4, { backend: 'oxigraph-server', options: { port: 7904, cacheDir: join(root, 'elsewhere') } });

    run('for n in 1 3 4; do seed_node_oxigraph_cache "$n"; done');

    expect(readdirSync(binaryDir(1))).toEqual([BINARY]);
    expect(existsSync(binaryDir(3))).toBe(false);
    expect(existsSync(binaryDir(4))).toBe(false);
    expect(existsSync(join(root, 'elsewhere'))).toBe(false);
  });

  it('keeps a managed node\'s binary once the node is up, replaces a different kept copy, and skips unfinished downloads', () => {
    managedNode(1);
    put(binaryDir(1), BINARY, 'checked');
    put(binaryDir(1), `${BINARY}.4242.tmp`, 'partial');

    expect(run('keep_node_oxigraph_cache 1')).toContain(`Node 1: kept ${BINARY}`);
    expect(readdirSync(keptDir)).toEqual([BINARY]);
    expect(read(keptDir, BINARY)).toBe('checked');

    // Unchanged: nothing to do.
    expect(run('keep_node_oxigraph_cache 1')).not.toContain('kept');

    // The node replaced a copy that failed its checksum check: the kept copy follows it.
    put(binaryDir(1), BINARY, 'downloaded again');
    run('keep_node_oxigraph_cache 1');
    expect(read(keptDir, BINARY)).toBe('downloaded again');
    expect(readdirSync(keptDir)).toEqual([BINARY]);
  });

  it('keeps nothing from a node that runs another store', () => {
    node(3, { backend: 'blazegraph', options: { url: 'http://127.0.0.1:9999/blazegraph/namespace/n3/sparql' } });
    put(binaryDir(3), BINARY, 'unchecked');

    run('keep_node_oxigraph_cache 3');

    expect(existsSync(keptDir)).toBe(false);
  });

  it('does nothing when the kept folder is set to an empty value', () => {
    managedNode(1);
    managedNode(2);
    put(binaryDir(1), BINARY, 'checked');

    run('keep_node_oxigraph_cache 1; seed_node_oxigraph_cache 2', '');

    expect(existsSync(binaryDir(2))).toBe(false);
    expect(readdirSync(root).sort()).toEqual(['devnet']);
  });

  it('start_node copies the kept binary in before it launches the node and keeps the node\'s copy only once the node is up', () => {
    const body = run('declare -f start_node');
    const seed = body.indexOf('seed_node_oxigraph_cache "$node_num"');
    const launch = body.indexOf('"$cli_entry" start');
    const notReady = body.indexOf('not ready after');
    const keep = body.indexOf('keep_node_oxigraph_cache "$node_num"');

    expect(seed).toBeGreaterThan(-1);
    expect(seed).toBeLessThan(launch);
    expect(keep).toBeGreaterThan(notReady);
    expect(body.slice(notReady, keep)).toContain('else');
  });
});
