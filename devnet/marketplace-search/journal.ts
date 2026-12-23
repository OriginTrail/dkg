import { DatabaseSync } from 'node:sqlite';
import { digest } from './search-index.js';

/** Prototype execution journal only. Payments continue using the existing buyer ledger. */
export class Journal {
  readonly db: DatabaseSync;
  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS executions(id TEXT PRIMARY KEY,input TEXT NOT NULL,status TEXT NOT NULL,result TEXT);
      CREATE TABLE IF NOT EXISTS effects(execution TEXT,id INTEGER,tool TEXT,input TEXT,status TEXT,output TEXT,PRIMARY KEY(execution,id));
      CREATE TABLE IF NOT EXISTS seller_runs(request TEXT PRIMARY KEY,definition TEXT NOT NULL,output TEXT NOT NULL);`);
  }
  begin(id: string, input: unknown): { replay: unknown } | undefined {
    if (!id || id.length > 128) throw new Error('INVALID_REQUEST_ID');
    const identity = digest(input);
    const existing = this.db.prepare('SELECT * FROM executions WHERE id=?').get(id);
    if (existing) {
      if (existing.input !== identity) throw new Error('REQUEST_ID_CONFLICT');
      if (existing.status !== 'completed') throw new Error('RECONCILIATION_REQUIRED');
      return { replay: JSON.parse(String(existing.result)) };
    }
    this.db.prepare('INSERT INTO executions VALUES(?,?,?,NULL)').run(id, identity, 'running');
  }
  finish(id: string, result: unknown): void {
    this.db
      .prepare('UPDATE executions SET status=?,result=? WHERE id=?')
      .run('completed', JSON.stringify(result), id);
  }
  interrupt(id: string): void {
    this.db.prepare('UPDATE executions SET status=? WHERE id=?').run('reconciling', id);
  }
  async effect(
    execution: string,
    id: number,
    tool: string,
    input: unknown,
    work: () => Promise<unknown>,
  ): Promise<unknown> {
    this.db
      .prepare('INSERT INTO effects VALUES(?,?,?,?,?,NULL)')
      .run(execution, id, tool, JSON.stringify(input), 'started');
    const output = await work();
    this.db
      .prepare('UPDATE effects SET status=?,output=? WHERE execution=? AND id=?')
      .run('completed', JSON.stringify(output), execution, id);
    return output;
  }
  counts() {
    return {
      executions: Number(this.db.prepare('SELECT count(*) n FROM executions').get()!.n),
      effects: Number(this.db.prepare('SELECT count(*) n FROM effects').get()!.n),
      sellerRuns: Number(this.db.prepare('SELECT count(*) n FROM seller_runs').get()!.n),
    };
  }
  close() {
    this.db.close();
  }
}
