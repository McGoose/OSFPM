import {
  drizzle as drizzlePg,
  type NodePgDatabase,
} from 'drizzle-orm/node-postgres';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import pg from 'pg';
import * as schema from './schema/index.js';

/**
 * Database configuration: the PostgreSQL database to open. PostgreSQL is the only
 * database the server and the admin command line run on (SIMPLIFY-1b); tests open
 * PGlite in memory with `createPgliteDatabase` (`test-support.ts`). The driver is
 * always named by the caller's configuration; it is never guessed from the shape of a
 * string.
 */
export type DbConfig = { readonly driver: 'postgres'; readonly url: string };

/**
 * A PostgreSQL handle over a node-postgres pool. `close` ends the pool. `db`
 * also gives the pool as `$client`, which the migrator needs to take a
 * connection and hold its lock on it.
 */
export type PostgresDb = {
  readonly driver: 'postgres';
  readonly db: NodePgDatabase<typeof schema> & { readonly $client: pg.Pool };
  readonly close: () => Promise<void>;
};

/**
 * The PostgreSQL base class both Drizzle instances extend. Code that only
 * runs queries should depend on this, not on a driver-specific type.
 */
export type SchemaDb = PgDatabase<PgQueryResultHKT, typeof schema>;

/**
 * A database handle, with queries typed on the shared base. `pglite` is the test
 * database (`createPgliteDatabase` in `test-support.ts`), which only tests open.
 */
export type Database = {
  readonly driver: 'postgres' | 'pglite';
  readonly db: SchemaDb;
  readonly close: () => Promise<void>;
};

/**
 * Opens the PostgreSQL database of `config`. It runs no migrations (see
 * `migrate`).
 *
 * The pool logs an idle connection that fails, by error class only, to standard
 * error, and recovers by opening a new connection on the next query. It does not
 * crash the process.
 *
 * @throws Error for a driver other than `postgres`, PGlite included: tests open that
 * with `createPgliteDatabase`. The message names the driver only, never the rest of
 * the config.
 */
export function createDatabase(config: DbConfig): PostgresDb {
  if (config.driver !== 'postgres') {
    // Report only the driver name: the rest of the config may hold credentials.
    throw new Error(
      `Unsupported database driver: ${String((config as { driver?: unknown }).driver)}`,
    );
  }
  const pool = new pg.Pool({ connectionString: config.url });
  // An idle connection can fail while nothing is using it: the server
  // restarts, or the network drops. The pool then emits 'error', and with no
  // listener Node throws it and the whole process dies. The pool has already
  // dropped the broken client and opens a new one for the next query, so
  // the listener only has to say so. It names the error's class and nothing
  // else: driver messages carry host names, user names or query values.
  pool.on('error', (error: unknown) => {
    const name =
      error instanceof Error ? error.constructor.name || error.name : '';
    console.error(
      `Database pool error on an idle connection: ${name || 'unknown error'}`,
    );
  });
  return {
    driver: 'postgres',
    db: drizzlePg({ client: pool, schema }),
    close: () => pool.end(),
  };
}
