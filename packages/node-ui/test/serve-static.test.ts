import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep, isAbsolute } from 'node:path';
import { handleNodeUIRequest } from '../src/api.js';
import { makeHarness } from './node-ui-http-harness.js';

let harness: ReturnType<typeof makeHarness>;
let baseUrl: string;

beforeAll(async () => {
  harness = makeHarness();
  const port = await harness.listen();
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await harness.close();
});

// --- Dashboard shell token injection ---

describe('serveStatic token injection', () => {
  let staticDir: string;

  afterEach(() => {
    if (staticDir) rmSync(staticDir, { recursive: true, force: true });
  });

  function setup(): void {
    staticDir = mkdtempSync(join(tmpdir(), 'dkg-shell-'));
    writeFileSync(join(staticDir, 'index.html'), '<html><head><title>DKG</title></head><body></body></html>');
  }

  function shellArgs(authToken: string | undefined, corsOrigin?: string) {
    return [
      { dataDir: staticDir }, staticDir, undefined, undefined, authToken, undefined, undefined,
      undefined, corsOrigin,
    ] as any;
  }

  it.each(['js', 'css'])('negotiates gzip for %s without changing the decoded content', async ext => {
    setup();
    harness.setArgs(shellArgs('secret-shell-token'));
    const text = '/* hello */'.repeat(512);
    writeFileSync(join(staticDir, `app.${ext}`), text);
    const asset = (accept: string) => fetch(`${baseUrl}/ui/app.${ext}`, { headers: { 'Accept-Encoding': accept } });
    const zipped = await asset('br, GZip;q=0.8');
    expect(zipped.headers.get('content-encoding')).toBe('gzip');
    expect(zipped.headers.get('vary')).toContain('Accept-Encoding');
    expect(zipped.headers.has('content-length')).toBe(false);
    expect(await zipped.text()).toBe(text);
    for (const encoding of ['identity', 'gzip;q=0, *;q=1', 'gzip;q=0.2, identity;q=1']) {
      const plain = await asset(encoding);
      expect(plain.headers.has('content-encoding')).toBe(false);
      expect(plain.headers.get('vary')).toContain('Accept-Encoding');
      expect(await plain.text()).toBe(text);
    }
    const shell = await fetch(`${baseUrl}/ui`, { headers: { 'Accept-Encoding': 'gzip' } });
    expect(shell.headers.has('content-encoding')).toBe(false);
    expect(await shell.text()).toContain('secret-shell-token');
  });

  it('embeds the token the caller passes', async () => {
    setup();
    harness.setArgs(shellArgs('shell-token-1'));

    const res = await fetch(`${baseUrl}/ui`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('<script>window.__DKG_TOKEN__="shell-token-1"</script></head>');
  });

  it('serves the same shell without a token when the caller passes none', async () => {
    setup();
    harness.setArgs(shellArgs(undefined));

    for (const path of ['/ui', '/ui/', '/ui/some/client/route']) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status, path).toBe(200);
      const body = await res.text();
      expect(body, path).toContain('<title>DKG</title>');
      expect(body, path).not.toContain('__DKG_TOKEN__');
    }
  });

  it('never marks the shell readable cross-origin', async () => {
    setup();
    harness.setArgs(shellArgs('shell-token-2', 'http://127.0.0.1:9200'));

    const res = await fetch(`${baseUrl}/ui`);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('serveStatic path traversal prevention', () => {
  let staticDir: string;

  function fakeDb(dir: string) { return { dataDir: dir } as any; }

  afterEach(() => {
    if (staticDir) rmSync(staticDir, { recursive: true, force: true });
  });

  function setup(): void {
    staticDir = mkdtempSync(join(tmpdir(), 'dkg-static-'));
    writeFileSync(join(staticDir, 'index.html'), '<html></html>');
    mkdirSync(join(staticDir, 'assets'), { recursive: true });
    writeFileSync(join(staticDir, 'assets', 'app.js'), 'console.log("ok")');
  }

  it('URL normalization prevents ../ traversal at the HTTP layer', async () => {
    setup();
    harness.setArgs([
      fakeDb(staticDir), staticDir, undefined, undefined, undefined, undefined, undefined,
    ] as any);

    // Real HTTP normalizes /ui/../../etc/passwd → /etc/passwd before it
    // reaches our handler, so the handler returns false (not its route)
    // and our harness emits a 404. That matches the original test's
    // assertion that `handled === false`.
    const res = await fetch(`${baseUrl}/ui/../../etc/passwd`);
    expect(res.status).toBe(404);
  });

  // The next two tests directly call handleNodeUIRequest with a hand-crafted
  // URL whose pathname bypasses normalization (defense-in-depth check). Since
  // we cannot send such a path through real HTTP without a custom client, we
  // exercise the handler directly here while still avoiding any req/res mocks
  // — we use a real http server, route the request through it, and let the
  // handler swap in the malicious URL via a small request middleware.
  it('rejects ../ traversal if URL bypasses normalization (defense-in-depth)', async () => {
    setup();
    const port = await new Promise<number>((resolve) => {
      const s = createServer((req, res) => {
        const rawUrl = { pathname: '/ui/../../etc/passwd', searchParams: new URLSearchParams() } as unknown as URL;
        handleNodeUIRequest(
          req, res, rawUrl, fakeDb(staticDir), staticDir,
          undefined, undefined, undefined, undefined, undefined,
        );
      });
      s.listen(0, '127.0.0.1', () => {
        const a = s.address() as AddressInfo;
        // Capture the server reference so we can close it after the request.
        (s as any).__port = a.port;
        resolve(a.port);
      });
      (globalThis as any).__lastTestServer = s;
    });

    const res = await fetch(`http://127.0.0.1:${port}/ui/x`);
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain('Forbidden');
    await new Promise<void>((r) => (globalThis as any).__lastTestServer.close(() => r()));
  });

  it('rejects deeply nested traversal if URL bypasses normalization', async () => {
    setup();
    const port = await new Promise<number>((resolve) => {
      const s = createServer((req, res) => {
        const rawUrl = { pathname: '/ui/assets/../../../etc/passwd', searchParams: new URLSearchParams() } as unknown as URL;
        handleNodeUIRequest(
          req, res, rawUrl, fakeDb(staticDir), staticDir,
          undefined, undefined, undefined, undefined, undefined,
        );
      });
      s.listen(0, '127.0.0.1', () => {
        const a = s.address() as AddressInfo;
        resolve(a.port);
      });
      (globalThis as any).__lastTestServer = s;
    });

    const res = await fetch(`http://127.0.0.1:${port}/ui/x`);
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain('Forbidden');
    await new Promise<void>((r) => (globalThis as any).__lastTestServer.close(() => r()));
  });

  it('serves valid /ui/index.html normally', async () => {
    setup();
    harness.setArgs([
      fakeDb(staticDir), staticDir, undefined, undefined, undefined, undefined, undefined,
    ] as any);

    const res = await fetch(`${baseUrl}/ui/index.html`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('<html>');
  });

  it('serves editor fonts and license files instead of the SPA fallback', async () => {
    setup();
    mkdirSync(join(staticDir, 'monaco'));
    const font = Buffer.from([0, 1, 0, 0, 255]);
    writeFileSync(join(staticDir, 'monaco', 'codicon-test.ttf'), font);
    writeFileSync(join(staticDir, 'monaco', 'LICENSE.txt'), 'Editor license');
    harness.setArgs([fakeDb(staticDir), staticDir, undefined, undefined, undefined, undefined, undefined] as any);
    const response = await fetch(`${baseUrl}/ui/monaco/codicon-test.ttf`);
    expect(response.headers.get('content-type')).toBe('font/ttf');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(font);
    const license = await fetch(`${baseUrl}/ui/monaco/LICENSE.txt`);
    expect(license.headers.get('content-type')).toContain('text/plain');
    expect(await license.text()).toBe('Editor license');
  });

  it('allows filenames starting with .. that are not traversals', () => {
    const base = '/srv/static';
    const file = resolve(base, '..page.html');
    const r = relative(base, file);
    expect(r).toBe('..page.html');
    expect(r === '..' || r.startsWith(`..${sep}`) || isAbsolute(r)).toBe(false);
  });

  it('serves valid /ui/ root normally', async () => {
    setup();
    harness.setArgs([
      fakeDb(staticDir), staticDir, undefined, undefined, undefined, undefined, undefined,
    ] as any);

    const res = await fetch(`${baseUrl}/ui/`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('<html>');
  });
});
