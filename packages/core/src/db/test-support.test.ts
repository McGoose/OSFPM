import { EventEmitter } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { createPgliteDatabase, guardTeardown } from './test-support.js';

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
