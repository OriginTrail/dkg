// Drives processes with the embedded store; ends one that takes too long.
import { fork } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const CHILD = fileURLToPath(new URL('./child.mjs', import.meta.url)), mem = (pid) => { try { const s = readFileSync(`/proc/${pid}/status`, 'utf8'), g = (k) => Math.round(Number(new RegExp(`${k}:\\s+(\\d+)`).exec(s)[1]) / 1024); return { now: g('VmRSS'), most: g('VmHWM') }; } catch { return { now: 0, most: 0 }; } };
export class Embedded {
  constructor(version, file) { this.version = version; this.file = file; }
  async start() { if (this.child) return this; const c = this.child = fork(CHILD, [this.version, this.file], { execArgv: ['--expose-gc', '--max-old-space-size=4096'], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }); const first = await new Promise((done) => { c.once('message', done); c.once('exit', (code, signal) => done({ no: `ended while loading (${code ?? signal})` })); }); if (first.no) throw new Error(`${this.version} ${first.no}`); this.load = first.ms; this.size = first.size; this.loaded = mem(c.pid).now; return this; }
  async stop() { const c = this.child; this.child = undefined; if (!c || c.exitCode !== null || c.signalCode) return; await new Promise((done) => { c.once('exit', done); c.kill('SIGKILL'); }); }
  /** ms, number of rows, and the most memory the process took meanwhile. */
  async send(message, limit = 30_000) {
    await this.start(); const c = this.child; try { writeFileSync(`/proc/${c.pid}/clear_refs`, '5'); } catch { /* the peak then counts from the start */ }
    let timer, onExit, onMessage; const a = await new Promise((done) => { onMessage = done; onExit = (code, signal) => done({ no: `the process ended (${code ?? signal})` }); c.once('message', onMessage); c.once('exit', onExit); timer = setTimeout(() => done({ no: `no end within ${limit / 1000} s`, late: true, ms: limit }), limit); c.send(message); });
    clearTimeout(timer); c.off('message', onMessage); c.off('exit', onExit); a.most = mem(c.pid).most; if (a.no) await this.stop(); return a;
  }
}
