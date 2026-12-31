import { describe, it, expect } from 'vitest';
import { acceptsGzip } from '../src/static-asset.js';

describe('acceptsGzip', () => {
  it('reads parameters with spaces around their semicolons', () => {
    expect(acceptsGzip('gzip ;  q=0.5')).toBe(true);
    expect(acceptsGzip('br, GZip;q=0.8')).toBe(true);
    expect(acceptsGzip('gzip ; q=0 , identity')).toBe(false);
    expect(acceptsGzip('gzip;q=0.2, identity ; q=1')).toBe(false);
  });

  it('declines an item whose weight is followed by another parameter, or left empty', () => {
    expect(acceptsGzip('gzip ; q=0.8 ; extra=1')).toBe(false);
    expect(acceptsGzip('gzip;q=0.8;')).toBe(false);
    expect(acceptsGzip('gzip;')).toBe(false);
    expect(acceptsGzip('gzip')).toBe(true);
    expect(acceptsGzip('*;q=0.5')).toBe(true);
  });

  it('reads a long run of spaces inside an item in linear time', () => {
    const header = `gzip${' '.repeat(64_000)}x, identity`;
    const started = performance.now();
    expect(acceptsGzip(header)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
