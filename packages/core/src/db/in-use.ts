import pg from 'pg';
import type { Database, DbConfig } from './client.js';
import { IN_USE_LOCK_KEY } from './migrate.js';

/**
 * Marks a database as in use, so that a command that changes what a running
 * server keeps in memory (the key commands, decision D-64, P-09a1) never runs
 * beside a server. One helper, `markDatabaseInUse`, decides what each kind of
 * process has to do; the server and the admin command line both call it.
 *
 * It is a session-level advisory lock (`IN_USE_LOCK_KEY`) on a connection of its
 * own that the process keeps, a `pg.Client` outside the pool (made with the same
 * connection string, so the pool keeps its configured size). A server holds it
 * *shared* for its whole life, so any number of servers coexist; a command that
 * needs every server stopped holds it *exclusive* while it runs. The two exclude
 * each other in both directions, and the database drops a lock whose process
 * dies. A server whose connection ends loses the lock, and the server stops (see
 * `onLost`). PostgreSQL is the only database a server or a command runs on
 * (SIMPLIFY-1b); a database a test hands in gets `testDatabaseMarker` instead.
 */

/**
 * What a process does with the database. `server` serves requests and may run
 * beside other servers. `offline-command` changes what a running server holds in
 * memory, so no server may run beside it. `online-command` changes nothing a
 * running server holds in memory, but it writes rows that a server writes too, under
 * the same locks (the admin commands `emergency-access`, `revoke-sessions` and
 * `run-cleanups`, P-09a2, decision D-81). `read-only-command` only reads (`info` and
 * `doctor`). So the last two run beside servers and take no lock.
 */
export type InUseRole =
  'server' | 'offline-command' | 'online-command' | 'read-only-command';

/**
 * What the process refused for: another process holds the in-use lock the wrong
 * way round. Carries only the driver and the role that was refused: no URL, no
 * setting, no key. A `server` that gets it is not failing but early: start-up
 * waits and tries again. A command stops.
 */
export class DatabaseInUseError extends Error {
  constructor(
    readonly driver: 'postgres',
    /** The role that could not take the marker. */
    readonly role: InUseRole,
  ) {
    super(messageFor(role));
    this.name = 'DatabaseInUseError';
  }
}

/** The text the operator reads, fixed for each role. */
function messageFor(role: InUseRole): string {
  return role === 'server'
    ? 'An admin command is using this database. The server waits until it has finished.'
    : 'A server is using this database. Stop every server, run the command, then start them again.';
}

/** A PostgreSQL connection that holds the lock, and the way to give it up. */
type HeldLock = { readonly release: () => Promise<void> };

/**
 * Takes the in-use advisory lock on a connection of its own, a `pg.Client` made
 * from `connectionString` (the string the pool is made from), with
 * `pg_try_advisory_lock_shared` for a server and `pg_try_advisory_lock` for a
 * command: neither waits, both answer at once. The connection stays open until
 * `release`, because the lock lives as long as the connection's session. It is
 * not one of the pool's, which therefore keeps its configured size. TCP keep-alive
 * is on, so a connection that a network fault cut without a word is noticed.
 *
 * Answers null, and keeps nothing, when another process holds the lock the wrong
 * way round. `onLost` is called, once, with the error, when the connection ends or
 * fails while the lock is held: the lock went with it. The listener is there from
 * the start, because without one Node would end the process on the connection's
 * `error` event.
 *
 * @throws Error as the driver gives it when the connection cannot be made.
 */
async function takePostgresLock(
  connectionString: string,
  mode: 'shared' | 'exclusive',
  onLost: ((error: Error) => void) | undefined,
): Promise<HeldLock | null> {
  const client = new pg.Client({ connectionString, keepAlive: true });
  // Only a connection that holds the lock can lose it: an error while connecting
  // or while giving it up is not a loss.
  let holding = false;
  let lost = false;
  client.on('error', (error: Error) => {
    if (!holding || lost) return;
    // A dropped connection reports itself twice (the server's last message, then
    // the closed socket): say so once.
    lost = true;
    onLost?.(error);
  });
  // Ends the connection and does not mind how: it is dead, or about to be.
  const hangUp = async () => {
    holding = false;
    await client.end().catch(() => undefined);
  };
  let taken: boolean;
  try {
    await client.connect();
    const result = await client.query<{ taken: boolean }>(
      mode === 'shared'
        ? 'select pg_try_advisory_lock_shared($1::bigint) as taken'
        : 'select pg_try_advisory_lock($1::bigint) as taken',
      [IN_USE_LOCK_KEY],
    );
    taken = result.rows[0]?.taken === true;
  } catch (error) {
    await hangUp();
    throw error;
  }
  if (!taken) {
    await hangUp();
    return null;
  }
  holding = true;
  return {
    release: async () => {
      if (!lost) {
        // Not a loss from here on, whatever the connection says while it closes.
        holding = false;
        try {
          await client.query(
            mode === 'shared'
              ? 'select pg_advisory_unlock_shared($1::bigint)'
              : 'select pg_advisory_unlock($1::bigint)',
            [IN_USE_LOCK_KEY],
          );
        } catch {
          // Ending the connection drops the lock too.
        }
      }
      await hangUp();
    },
  };
}

/** What `markDatabaseInUse` hands back. */
export type InUseMarker = {
  /**
   * Takes the advisory lock on a connection of its own (a no-op for a read-only or an
   * online command, and when the marker is held already).
   *
   * @throws DatabaseInUseError when another process holds the lock the wrong way
   * round. The driver's own errors, such as an unreachable host, are thrown as they
   * come.
   */
  readonly attach: () => Promise<void>;
  /**
   * Gives the marker up and closes `database`: it lets go of the lock first, so that
   * a command that waits for it is not kept waiting by a pool that is slow to end.
   * Safe to call more than once. Leave `database` out when it was never opened.
   */
  readonly close: (database?: Database) => Promise<void>;
};

/**
 * The one decision about marking a database as in use (see the top of this file).
 * Nothing happens until `attach`, which opens the lock's own connection.
 *
 * The server calls it with `server` and the admin command line with
 * `offline-command`, `online-command` or `read-only-command`; the last two take
 * no lock.
 *
 * @param options.onLost Called, once, with the error, when the connection that holds
 * the lock ends or fails. The lock is gone then, and a command could run beside the
 * server, so the server stops (`startServer`). Logging the error means its class name
 * only.
 */
export function markDatabaseInUse(
  config: Extract<DbConfig, { readonly driver: 'postgres' }>,
  role: InUseRole,
  options: { readonly onLost?: (error: Error) => void } = {},
): InUseMarker {
  const connectionString = config.url;
  let held: HeldLock | undefined;
  let closed = false;
  return {
    attach: async () => {
      if (
        closed ||
        held !== undefined ||
        role === 'online-command' ||
        role === 'read-only-command'
      ) {
        return;
      }
      const taken = await takePostgresLock(
        connectionString,
        role === 'server' ? 'shared' : 'exclusive',
        options.onLost,
      );
      if (taken === null) throw new DatabaseInUseError('postgres', role);
      if (closed) {
        // `close` ran while the lock was being taken: give it straight back.
        await taken.release();
        return;
      }
      held = taken;
    },
    close: async (database) => {
      closed = true;
      const lock = held;
      held = undefined;
      try {
        await lock?.release();
      } finally {
        await database?.close();
      }
    },
  };
}

/**
 * The marker of a database a test opened itself and handed in, such as `startServer`'s
 * `testDatabase`: `attach` does nothing, and `close` closes the database. Tests only;
 * a server or a command that opens its own database uses `markDatabaseInUse`.
 */
export function testDatabaseMarker(): InUseMarker {
  // An injected test database (PGlite in memory) has no other process to keep out, so the marker does nothing.
  return {
    attach: () => Promise.resolve(),
    close: async (database) => {
      await database?.close();
    },
  };
}
