// clock.config.mjs: the config of the Blazegraph check (lane.config.mjs) with the watch, and with $WATCH_DELAY_MS more for each call of the store.
import { fileURLToPath } from 'node:url';
import base from './lane.config.mjs';
import { watchPlugin } from './watch-plugin.mjs';
const { server, setupFiles, ...test } = base.test;
export default { ...base, plugins: [watchPlugin(), ...base.plugins],
  test: { ...test, setupFiles: [...(setupFiles ?? []), ...(process.env.WATCH_DELAY_MS ? [fileURLToPath(new URL('./delay-setup.mjs', import.meta.url))] : [])],
    server: { ...server, deps: { ...server.deps, inline: [...server.deps.inline, /store-clock\/watch/] } } } };
