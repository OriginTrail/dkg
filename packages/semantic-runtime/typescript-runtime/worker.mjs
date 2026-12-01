import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
let component;
let stopped = false;
const send = value => { if (process.connected && !stopped) process.send(value); };
process.on('message', async message => {
  try {
    if (message.type === 'start') {
      if (component) throw new Error('Already initialized');
      const { instantiate } = await import(pathToFileURL(join(message.directory, 'component.js')).href);
      component = await instantiate(async filename => WebAssembly.compile(await readFile(join(message.directory, filename))), {});
      // The host is told before the Program runs, which may never yield: its time is its own from here, not before.
      await new Promise(resolve => (process.connected && !stopped ? process.send({ type: 'started' }, resolve) : resolve()));
      component.start(message.inputs);
    } else if (message.type === 'settle') component.settle(message.id, message.result);
    else throw new Error('Unknown host request');
    const state = component.inspect();
    // The Program's own: what it returned or asked for is over the bounds. The host is told so.
    if (Buffer.byteLength(state) > 262144) throw Object.assign(new Error('Program response exceeds 256 KiB'), { program: true });
    send({ type: 'state', state, ...(message.type === 'settle' ? { completedId: message.id } : {}) });
  } catch (error) {
    send({ type: 'error', error: String(error).slice(0, 2048), ...(error?.program === true ? { program: true } : {}) });
    stopped = true;
  }
});
