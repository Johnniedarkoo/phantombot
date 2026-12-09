import type { Database, Statement } from "bun:sqlite";

/**
 * Make `db.close()` finalize every statement `db.prepare()` handed out.
 *
 * SQLite defers closing a connection until all of its statements are
 * finalized. Bun finalizes a prepared statement only when it is garbage
 * collected, so after `close()` the database files can stay open for a while.
 * On Linux that is invisible; on Windows the open files block deleting or
 * replacing the database (tests removing their temp dirs fail with EBUSY).
 *
 * Statements are held weakly, so a long-running process that prepares per
 * call does not accumulate them.
 */
export function finalizeStatementsOnClose<T extends Database>(db: T): T {
  const live = new Set<WeakRef<Statement>>();
  const registry = new FinalizationRegistry<WeakRef<Statement>>((ref) => live.delete(ref));
  const prepare = db.prepare.bind(db) as (...args: unknown[]) => Statement;
  const close = db.close.bind(db);
  (db as { prepare: unknown }).prepare = (...args: unknown[]) => {
    const statement = prepare(...args);
    const ref = new WeakRef(statement);
    live.add(ref);
    registry.register(statement, ref);
    return statement;
  };
  (db as { close: unknown }).close = (throwOnError?: boolean) => {
    for (const ref of live) {
      try {
        ref.deref()?.finalize();
      } catch {
        // already finalized
      }
    }
    live.clear();
    return close(throwOnError);
  };
  return db;
}
