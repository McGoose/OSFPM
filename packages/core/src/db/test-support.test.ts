import { EventEmitter } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { markDatabaseInUse } from './in-use.js';
import {
  createPgliteDatabase,
  endInUseHolders,
  guardTeardown,
  inUseHolders,
  testTargets,
  type TestTarget,
} from './test-support.js';

/** The error PostgreSQL sends to a connection that `drop database ... with (force)` closes. */
const shutdown = () =>
  Object.assign(
    new Error('terminating connection due to administrator command'),
    { code: '57P01' },
  );

/**
 * The guard that a test's own pool needs when the test drops its database with `force`.
 * A pool is made and never used, so nothing connects, and errors are put on it by hand.
 */
describe('guardTeardown', () => {
  const poolOf = () =>
    new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/nothing' });

  it('rethrows every error until the test says it is tearing down, as an unhandled pool error would fail the run', async () => {
    const pool = poolOf();
    guardTeardown(pool);
    expect(() => pool.emit('error', shutdown())).toThrow(
      'terminating connection',
    );
    await pool.end();
  });

  it('lets the shutdown error of a forced drop (57P01) pass once teardown has begun, on the pool and on its clients, and nothing else', async () => {
    const pool = poolOf();
    const beginTeardown = guardTeardown(pool);
    beginTeardown();
    expect(() => pool.emit('error', shutdown())).not.toThrow();
    // Any other error is still a failure of the run.
    expect(() => pool.emit('error', new Error('boom'))).toThrow('boom');
    expect(() =>
      pool.emit('error', Object.assign(new Error('lost'), { code: '08006' })),
    ).toThrow('lost');
    // A connection the pool makes gets the same handler.
    const client = new EventEmitter();
    pool.emit('connect', client);
    expect(() => client.emit('error', shutdown())).not.toThrow();
    expect(() => client.emit('error', new Error('boom'))).toThrow('boom');
    await pool.end();
  });
});

/** PGlite, the test database: opened here, never by `createDatabase` (SIMPLIFY-1b). */
describe('createPgliteDatabase', () => {
  it('opens an in-memory database, and close ends it', async () => {
    const database = createPgliteDatabase();

    expect(database.driver).toBe('pglite');
    const result = await database.db.execute(sql`select 1 as one`);
    expect(result.rows[0]).toEqual({ one: 1 });

    await database.close();
    await expect(database.db.execute(sql`select 1`)).rejects.toThrow();
  });

  it('opens one over a client the test made, and close closes that client', async () => {
    const client = new PGlite();
    await client.exec('create table kept (id int)');

    const database = createPgliteDatabase(client);

    // The same client, so what the test made is there.
    const result = await database.db.execute(
      sql`select count(*)::int as tables from information_schema.tables where table_name = 'kept'`,
    );
    expect(result.rows[0]).toEqual({ tables: 1 });
    await database.close();
    expect(client.closed).toBe(true);
  });
});

/** The PostgreSQL target, when `DATABASE_URL` names a server. */
const postgres = testTargets.find((target) => target.name === 'postgres');

/**
 * `pg_locks` covers every database of the server, so a helper that reads it must
 * keep to its own: test files run side by side, and a developer's server may hold its
 * lock on the same PostgreSQL (CLAUDE.md, Workflow).
 */
describe.skipIf(postgres === undefined)(
  'the in-use lock helpers, on PostgreSQL',
  () => {
    type Created = Awaited<ReturnType<TestTarget['create']>>;
    let mine: Created;
    let other: Created;
    beforeEach(async () => {
      mine = await postgres!.create();
      other = await postgres!.create();
    });
    afterEach(async () => {
      await mine.cleanup();
      await other.cleanup();
    });

    it('count and end only the locks of their own database, never those of another', async () => {
      // A server on another database of the same PostgreSQL holds its lock.
      const elsewhere = markDatabaseInUse(
        { driver: 'postgres', url: other.url! },
        'server',
      );
      await elsewhere.attach();
      try {
        expect(await inUseHolders(other.database.db)).toBe(1);

        expect(await inUseHolders(mine.database.db)).toBe(0);
        expect(await endInUseHolders(mine.database.db)).toBe(0);
        // The other server's lock is still there.
        expect(await inUseHolders(other.database.db)).toBe(1);
      } finally {
        await elsewhere.close();
      }
    });
  },
);
