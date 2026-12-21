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
    // An item is a name and at most one parameter, q. Anything else after the first semicolon,
    // an empty value or a second parameter, makes the whole rest fail the anchored match: weight 0.
    const cut = item.indexOf(';');
    const name = (cut === -1 ? item : item.slice(0, cut)).trim();
    if (!name) continue;
    const weight = cut === -1 ? 1 : Number(/^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(item.slice(cut + 1).trim())?.[1]);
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
