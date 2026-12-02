import { existsSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createDatabase, type Database } from './client.js';
import {
  DatabaseInUseError,
  markDatabaseInUse,
  testDatabaseMarker,
} from './in-use.js';
import {
  createMigratedDatabase,
  endInUseHolders,
  inUseHolders,
  testTargets,
} from './test-support.js';

/**
 * A port of this machine that nothing listens on: the system picks a free one, which is
 * then given back. A fixed port could be taken by something the machine runs.
 */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

describe('the marker of a test database that is handed in', () => {
  /** A database that notes when it is closed. */
  function fakeDatabase(events: string[]): Database {
    return {
      driver: 'pglite',
      db: {},
      close: () => {
        events.push('closed');
        return Promise.resolve();
      },
    } as unknown as Database;
  }

  it('takes no lock and writes no file: attach does nothing, and close closes the database', async () => {
    const events: string[] = [];
    const marker = testDatabaseMarker();

    await expect(marker.attach()).resolves.toBeUndefined();
    await marker.close(fakeDatabase(events));
    // Leaving the database out, as a server that failed before it had one does.
    await marker.close();

    expect(events).toEqual(['closed']);
    // The lock file of the PGlite data directory is gone with it (SIMPLIFY-1b).
    for (const folder of [process.cwd(), tmpdir()]) {
      expect(existsSync(join(folder, 'osfpm.lock'))).toBe(false);
    }
  });
});

describe('which roles take the PostgreSQL lock', () => {
  // A port of this machine where nothing listens: a role that tries to take the lock
  // opens a connection and is refused, so what the marker does shows without a server.
  let url: string;
  beforeAll(async () => {
    url = `postgres://osfpm:none@127.0.0.1:${await closedPort()}/none`;
  });
  const config = () => ({ driver: 'postgres', url }) as const;

  it.each(['online-command', 'read-only-command'] as const)(
    'takes none for the %s role, which runs beside servers: it never opens the lock connection',
    async (role) => {
      const marker = markDatabaseInUse(config(), role);

      await expect(marker.attach()).resolves.toBeUndefined();
      await marker.close();
    },
  );

  it.each(['server', 'offline-command'] as const)(
    'takes it for the %s role, which is what makes the case above prove something',
    async (role) => {
      const marker = markDatabaseInUse(config(), role);

      await expect(marker.attach()).rejects.toMatchObject({
        code: 'ECONNREFUSED',
      });
      await marker.close();
    },
  );
});

/** The PostgreSQL target, when `DATABASE_URL` names a server. PGlite has one connection and one process. */
const postgres = testTargets.find((target) => target.name === 'postgres');

describe.skipIf(postgres === undefined)(
  'the in-use marker on PostgreSQL',
  () => {
    let database: Database;
    let url: string;
    let cleanup: () => Promise<void>;

    beforeEach(async () => {
      const created = await createMigratedDatabase(postgres!);
      database = created.database;
      cleanup = created.cleanup;
      url = created.url!;
    });
    afterEach(async () => {
      await cleanup();
    });

    // Each marker has a connection of its own, so two markers are two processes as
    // far as the database can tell.
    const config = () => ({ driver: 'postgres', url }) as const;
    const holders = () => inUseHolders(database.db);

    it('lets any number of servers hold it together', async () => {
      const a = markDatabaseInUse(config(), 'server');
      const b = markDatabaseInUse(config(), 'server');

      await a.attach();
      await b.attach();

      expect(await holders()).toBe(2);
      await a.close();
      await b.close();
    });

    it('refuses a command while a server holds it, and tells the operator to stop every server', async () => {
      const server = markDatabaseInUse(config(), 'server');
      await server.attach();
      const command = markDatabaseInUse(config(), 'offline-command');

      const error = await command.attach().then(
        () => undefined,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(DatabaseInUseError);
      expect((error as DatabaseInUseError).message).toBe(
        'A server is using this database. Stop every server, run the command, then start them again.',
      );
      expect(await holders()).toBe(1);
      await command.close();
      await server.close();
    });

    it('refuses a server while a command holds it, which start-up takes for "not ready yet"', async () => {
      const command = markDatabaseInUse(config(), 'offline-command');
      await command.attach();
      const server = markDatabaseInUse(config(), 'server');

      const error = await server.attach().then(
        () => undefined,
        (caught: unknown) => caught,
      );

      expect(error).toBeInstanceOf(DatabaseInUseError);
      expect(error).toMatchObject({ driver: 'postgres', role: 'server' });
      await server.close();
      await command.close();
    });

    it('refuses a second command while one runs', async () => {
      const one = markDatabaseInUse(config(), 'offline-command');
      await one.attach();
      const two = markDatabaseInUse(config(), 'offline-command');

      await expect(two.attach()).rejects.toBeInstanceOf(DatabaseInUseError);
      await two.close();
      await one.close();
    });

    it.each(['online-command', 'read-only-command'] as const)(
      'takes nothing for the %s role, which runs beside a server and beside a command',
      async (role) => {
        const server = markDatabaseInUse(config(), 'server');
        await server.attach();
        const beside = markDatabaseInUse(config(), role);
        await beside.attach();
        expect(await holders()).toBe(1);

        await server.close();
        const command = markDatabaseInUse(config(), 'offline-command');
        await command.attach();
        await beside.attach();
        expect(await holders()).toBe(1);

        await beside.close();
        await command.close();
      },
    );

    it('lets the next one in as soon as the holder has closed, and lets go of the lock itself', async () => {
      const command = markDatabaseInUse(config(), 'offline-command');
      await command.attach();
      await command.close();
      expect(await holders()).toBe(0);

      const server = markDatabaseInUse(config(), 'server');
      await server.attach();
      expect(await holders()).toBe(1);
      await server.close();
      expect(await holders()).toBe(0);
    });

    it('holds one lock however often it is attached, and gives it back when closed along with the database', async () => {
      const own = createDatabase({ driver: 'postgres', url });
      const server = markDatabaseInUse(config(), 'server');

      await server.attach();
      await server.attach();
      expect(await holders()).toBe(1);

      await server.close(own);
      expect(await holders()).toBe(0);
    });

    it('reports a connection that ended once, with the error, without a crash, and is no longer in the way of a command', async () => {
      const onLost = vi.fn<(error: Error) => void>();
      const server = markDatabaseInUse(config(), 'server', { onLost });
      await server.attach();
      expect(await holders()).toBe(1);

      // Another session ends the one that holds the lock, as a database restart would.
      expect(await endInUseHolders(database.db)).toBe(1);
      await vi.waitFor(() => expect(onLost).toHaveBeenCalled(), 5_000);

      // The lock went with the connection, so a command is no longer kept out.
      expect(await holders()).toBe(0);
      const command = markDatabaseInUse(config(), 'offline-command');
      await command.attach();
      await command.close();
      // Giving up a lost marker does not throw, and says nothing more.
      await server.close();
      expect(onLost).toHaveBeenCalledTimes(1);
      expect(onLost.mock.calls[0]![0]).toBeInstanceOf(Error);
    });

    it('does not call onLost for a connection it ends itself', async () => {
      const onLost = vi.fn();
      const server = markDatabaseInUse(config(), 'server', { onLost });
      await server.attach();

      await server.close();
      // Give a late error event the time it would need.
      await new Promise((resolve) => setTimeout(resolve, 200));

      expect(onLost).not.toHaveBeenCalled();
    });
  },
);
