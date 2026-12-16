import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";

/*
 * The slice of bun:sqlite's Database that jobbo uses. Local runs and tests use bun:sqlite itself;
 * the Lambda bundle runs on Node, where the same calls are served by node:sqlite.
 */

export interface Statement<Row, Params> {
  get(...params: Params extends unknown[] ? Params : [Params]): Row | null;
  all(...params: Params extends unknown[] ? Params : [Params]): Row[];
  run(...params: Params extends unknown[] ? Params : [Params]): { changes: number };
}

export interface Database {
  query<Row = unknown, Params = unknown[]>(sql: string): Statement<Row, Params>;
  /** Runs SQL that returns no rows; with no params it may hold several statements. */
  run(sql: string, ...params: unknown[]): void;
  /** Wraps `fn` so each call runs in a transaction (a savepoint when nested). */
  transaction<T>(fn: () => T): () => T;
  close(): void;
}

class NodeStatement<Row, Params> implements Statement<Row, Params> {
  private readonly statement: StatementSync;

  constructor(statement: StatementSync) {
    this.statement = statement;
  }

  get(...params: Params extends unknown[] ? Params : [Params]): Row | null {
    return (this.statement.get(...(params as SQLInputValue[])) as Row | undefined) ?? null;
  }

  all(...params: Params extends unknown[] ? Params : [Params]): Row[] {
    return this.statement.all(...(params as SQLInputValue[])) as Row[];
  }

  run(...params: Params extends unknown[] ? Params : [Params]): { changes: number } {
    return { changes: Number(this.statement.run(...(params as SQLInputValue[])).changes) };
  }
}

class NodeDatabase implements Database {
  private readonly db: DatabaseSync;
  private readonly statements = new Map<string, NodeStatement<unknown, unknown>>();
  private depth = 0;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  query<Row = unknown, Params = unknown[]>(sql: string): Statement<Row, Params> {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = new NodeStatement(this.db.prepare(sql));
      this.statements.set(sql, statement);
    }
    return statement as unknown as Statement<Row, Params>;
  }

  run(sql: string, ...params: unknown[]): void {
    if (params.length === 0) this.db.exec(sql);
    else (this.query(sql) as NodeStatement<unknown, unknown[]>).run(...params);
  }

  transaction<T>(fn: () => T): () => T {
    return () => {
      const outermost = this.depth === 0;
      const savepoint = `jobbo_${this.depth}`;
      this.db.exec(outermost ? "BEGIN" : `SAVEPOINT ${savepoint}`);
      this.depth++;
      let result: T;
      try {
        result = fn();
      } catch (error) {
        this.depth--;
        this.db.exec(outermost ? "ROLLBACK" : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
        throw error;
      }
      this.depth--;
      this.db.exec(outermost ? "COMMIT" : `RELEASE ${savepoint}`);
      return result;
    };
  }

  close(): void {
    this.db.close();
  }
}

const bun = "Bun" in globalThis ? await import("bun:sqlite") : undefined;
const node = bun ? undefined : await import("node:sqlite");

/** Opens (creating if needed) the database at `path`; ":memory:" is an in-memory one. */
export function openDatabase(path: string): Database {
  // bun:sqlite's generics differ from the interface above, but the calls jobbo makes are the same.
  if (bun) return new bun.Database(path, { create: true, strict: true }) as unknown as Database;
  return new NodeDatabase(new node!.DatabaseSync(path));
}
