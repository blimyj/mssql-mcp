import sql from 'mssql';
import { resolveDb, type DbEntry } from './config.js';

const pools = new Map<string, Promise<sql.ConnectionPool>>();

/**
 * What a pool is used for. analyze_query turns on session-level SET STATISTICS options,
 * and the driver does not reset a connection when it returns to the pool. If the batch
 * is cut short (timeout, unknown table) the options stay on, so those connections are
 * kept apart: 'plan' may carry STATISTICS XML (needs SHOWPLAN), 'stats' only IO/TIME.
 * Everything else uses 'main', which never has them set.
 */
export type PoolPurpose = 'main' | 'plan' | 'stats';

/**
 * Lazily create and reuse one connection pool per configured database and purpose.
 * Reusing pools gives persistent state across tool calls (no reconnect per query).
 */
export function getPool(
  db: DbEntry | string | undefined,
  purpose: PoolPurpose = 'main'
): Promise<sql.ConnectionPool> {
  const entry = typeof db === 'object' ? db : resolveDb(db);
  const key = `${entry.name}\u0000${purpose}`;
  let p = pools.get(key);
  if (!p) {
    const pool = new sql.ConnectionPool(entry.sql);
    p = pool.connect().catch((err) => {
      pools.delete(key); // allow a later retry after a failed connect
      throw err;
    });
    pools.set(key, p);
  }
  return p;
}

export async function closePools(): Promise<void> {
  const all = [...pools.values()];
  pools.clear();
  await Promise.all(
    all.map(async (p) => {
      const pool = await p.catch(() => null);
      if (pool) await pool.close();
    })
  );
}
