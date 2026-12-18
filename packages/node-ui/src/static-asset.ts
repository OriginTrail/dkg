// SPDX-License-Identifier: Apache-2.0
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { pipeline } from 'node:stream';
import { createGzip } from 'node:zlib';
import { MIME } from './static-content-types.js';

export function acceptsGzip(header: string): boolean {
  const weights = new Map<string, number>();
  for (const item of header.toLowerCase().split(',')) {
    const [name, ...params] = item.split(';').map((part) => part.trim());
    if (!name) continue;
    const weight = params.length === 0 ? 1 : Number(/^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(params.join(';'))?.[1]);
    weights.set(name, Number.isFinite(weight) ? weight : 0);
  }
  const gzip = weights.get('gzip') ?? weights.get('*') ?? 0;
  return gzip > 0 && gzip >= (weights.get('identity') ?? 0);
}

/** Files only. The HTML shell with the injected token never enters this path. */
export async function streamStaticAsset(res: ServerResponse, path: string, extension: string, accepted = ''): Promise<void> {
  const { size } = await stat(path);
  const compressible = extension === '.js' || extension === '.css';
  const gzip = compressible && acceptsGzip(accepted);
  if (compressible) res.appendHeader('Vary', 'Accept-Encoding');
  res.writeHead(200, {
    'Content-Type': MIME[extension] ?? 'application/octet-stream',
    'Cache-Control': extension === '.html' ? 'no-cache' : 'public, max-age=31536000, immutable',
    ...(gzip ? { 'Content-Encoding': 'gzip' } : { 'Content-Length': size }),
  });
  const file = createReadStream(path);
  // pipeline tears down both the file and the encoder on a disconnected browser.
  const done = (error: NodeJS.ErrnoException | null) => { if (error && !res.destroyed) res.destroy(error); };
  if (gzip) pipeline(file, createGzip({ level: 1 }), res, done);
  else pipeline(file, res, done);
}
