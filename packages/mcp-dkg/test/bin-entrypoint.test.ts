import { afterEach, expect, it, vi } from 'vitest';

// The bin must start the server however npm launches it, including through
// the `node_modules/.bin/dkg-mcp` symlink on Linux and macOS, where
// `process.argv[1]` is the link path. So `src/index.ts` must call `main()`
// unconditionally, with no `process.argv` check. server-startup.test.ts
// checks that importing the package root (`src/main.ts`) starts nothing.
const main = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../src/main.js', () => ({ main }));

const originalArgv = process.argv;
afterEach(() => {
  process.argv = originalArgv;
  vi.resetModules();
  main.mockClear();
});

it('starts the server when argv[1] is a path other than the bin file (npm symlink)', async () => {
  process.argv = [process.execPath, '/usr/lib/node_modules/.bin/dkg-mcp'];
  await import('../src/index.js');
  expect(main).toHaveBeenCalledTimes(1);
});

