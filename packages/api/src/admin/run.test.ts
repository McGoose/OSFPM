import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_COMMANDS } from '@osfpm/core/src/auth/admin-report.js';
import {
  markSetupComplete,
  seedInstallation,
} from '@osfpm/core/src/auth/test-support.js';
import { createDatabase, type Database } from '@osfpm/core/src/db/client.js';
import type { InUseRole } from '@osfpm/core/src/db/in-use.js';
import {
  createMigratedDatabase,
  databaseExists,
  inUseHolders,
  testTargets,
} from '@osfpm/core/src/db/test-support.js';
import {
  TEST_DATA_KEYS,
  TEST_SECRET_KEY_BASE64,
} from '@osfpm/core/src/keys/test-support.js';
import type { Config } from '../config.js';
import { startServer } from '../server.js';
import type { StartupSteps } from '../startup.js';
import { openAdminSession, roleOf, type AdminContext } from './session.js';
import { FAKE_DATABASE_URL, runCommand } from './test-support.js';
import type { DoctorReport } from './doctor.js';

/**
 * The guards every command goes through, with real databases and real servers: the
 * role each command marks the database with, the command line never makes a
 * database, and the commands that only read or only write rows run beside servers.
 * PostgreSQL is the only database a command runs on (SIMPLIFY-1b), so the tests that
 * open one from the settings are skipped without `DATABASE_URL`. The commands' own
 * answers are in their own test files.
 */
const PUBLIC_URL = 'http://localhost:3000';
const quiet = { stderr: { write: () => true } };
const NO_WORK: StartupSteps = {
  migrate: () => Promise.resolve(),
  syncPermissions: () => Promise.resolve(),
};

/** The role of every `markDatabaseInUse` call in this file, in order. */
const markedWith = vi.hoisted(() => [] as InUseRole[]);

// The real marker, with the role of each call noted, so a test can see which role
// `openAdminSession` asked for.
vi.mock('@osfpm/core/src/db/in-use.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@osfpm/core/src/db/in-use.js')>();
  return {
    ...original,
    markDatabaseInUse: ((
      ...args: Parameters<typeof original.markDatabaseInUse>
    ) => {
      markedWith.push(args[1]);
      return original.markDatabaseInUse(...args);
    }) as typeof original.markDatabaseInUse,
  };
});

function serverConfig(database: Config['database']): Config {
  return {
    database,
    dataKeys: TEST_DATA_KEYS,
    host: '127.0.0.1',
    port: 0,
    logLevel: 'silent',
    publicOrigin: PUBLIC_URL,
    autoMigrate: true,
    trustedProxies: [],
  };
}

describe('the in-use role of each command', () => {
  // A list that pins every command: a new command is listed here, with the role its
  // author chose, in the same commit. The role says what the command does to a
  // running server, not only whether it writes (decisions D-64 and D-81).
  it('is online for the commands that only write rows a server writes too, and read-only for the ones that only read, and no command is offline', () => {
    const roles = Object.fromEntries(
      ADMIN_COMMANDS.map((command) => [command, roleOf(command)]),
    );

    expect(roles).toEqual({
      info: 'read-only-command',
      doctor: 'read-only-command',
      'emergency-access': 'online-command',
      'revoke-sessions': 'online-command',
      'run-cleanups': 'online-command',
    });
  });

  it.each(ADMIN_COMMANDS)(
    'is the one openAdminSession marks the database with for %s: it is told the command, never a role',
    async (command) => {
      // A test database the session is given; the settings' address is never opened,
      // because no command's role takes a lock.
      const database: Database = createDatabase({ driver: 'pglite' });
      const context: AdminContext = {
        env: {},
        stdout: quiet.stderr,
        stderr: quiet.stderr,
        database,
      };
      markedWith.length = 0;
      try {
        const session = await openAdminSession(
          serverConfig({ driver: 'postgres', url: FAKE_DATABASE_URL }),
          context,
          command,
        );
        await session.close();

        expect(markedWith).toEqual([roleOf(command)]);
      } finally {
        await database.close();
      }
    },
  );
});

/** The PostgreSQL target, when `DATABASE_URL` names a server. */
const postgres = testTargets.find((target) => target.name === 'postgres');

describe.skipIf(postgres === undefined)(
  'the admin command line on a database that does not exist, on PostgreSQL',
  () => {
    let database: Database;
    let cleanup: () => Promise<void>;
    beforeEach(async () => {
      // A database of the test server, to ask it which databases it has.
      ({ database, cleanup } = await postgres!.create());
    });
    afterEach(async () => {
      await cleanup();
    });

    it.each([['info'], ['doctor']])(
      'never makes one: %s is refused, repeats nothing of the address, and the database is still not there',
      async (command) => {
        const name = `osfpm_missing_${randomBytes(6).toString('hex')}`;
        const url = new URL(process.env.DATABASE_URL!);
        url.pathname = `/${name}`;

        const { code, stdout, stderr } = await runCommand([command, '--json'], {
          env: {
            DATABASE_URL: url.toString(),
            OSFPM_SECRET_KEY: TEST_SECRET_KEY_BASE64,
            OSFPM_PUBLIC_URL: PUBLIC_URL,
          },
        });

        expect(code).toBe(1);
        if (command === 'info') {
          expect(stdout).toBe('');
          // The class and the SQLSTATE of "no such database", never the message.
          expect(stderr).toContain('(3D000)');
        } else {
          // `doctor` says what is wrong instead of refusing.
          const report = JSON.parse(stdout) as DoctorReport;
          expect(
            report.checks.find((check) => check.id === 'database'),
          ).toMatchObject({
            status: 'fail',
            reason: expect.stringContaining('(3D000)') as string,
          });
        }
        expect(stdout + stderr).not.toContain(name);
        expect(await databaseExists(database.db, name)).toBe(false);
      },
    );
  },
);

describe.skipIf(postgres === undefined)(
  'the commands that take no lock, on PostgreSQL',
  () => {
    let url: string;
    let cleanup: () => Promise<void>;
    let holders: () => Promise<number>;

    beforeEach(async () => {
      const created = await createMigratedDatabase(postgres!);
      url = created.url!;
      cleanup = created.cleanup;
      holders = () => inUseHolders(created.database.db);
      await seedInstallation(created.database);
      await markSetupComplete(created.database);
    });
    afterEach(async () => {
      await cleanup();
    });

    const environment = () => ({
      DATABASE_URL: url,
      OSFPM_SECRET_KEY: TEST_SECRET_KEY_BASE64,
      OSFPM_PUBLIC_URL: PUBLIC_URL,
    });

    it('open their own connection from the settings, run beside a running server, and leave nothing held', async () => {
      const server = await startServer(
        serverConfig({ driver: 'postgres', url }),
        { signals: new EventEmitter(), startupSteps: NO_WORK, ...quiet },
      );
      try {
        await server.ready;
        expect(await holders()).toBe(1);

        const info = await runCommand(['info', '--json'], {
          env: environment(),
        });
        const doctor = await runCommand(['doctor'], { env: environment() });

        expect(info.code).toBe(0);
        expect(JSON.parse(info.stdout)).toMatchObject({
          migrations: { pending: 0 },
        });
        expect(doctor.stdout).toContain('Audit: one admin.command-run event');
        // Only the server's lock: a read-only command takes none.
        expect(await holders()).toBe(1);
      } finally {
        await server.stop();
      }
      expect(await holders()).toBe(0);
    });

    it('lets the three commands that write rows run beside a running server, and leave nothing held', async () => {
      const server = await startServer(
        serverConfig({ driver: 'postgres', url }),
        { signals: new EventEmitter(), startupSteps: NO_WORK, ...quiet },
      );
      try {
        await server.ready;
        expect(await holders()).toBe(1);

        const cleanups = await runCommand(['run-cleanups'], {
          env: environment(),
        });
        const revoke = await runCommand(['revoke-sessions', '--all'], {
          env: environment(),
        });
        // Setup was marked complete and there is no one to give access to: refused for
        // that reason, which shows the lock did not stop it.
        const emergency = await runCommand(
          ['emergency-access', '--email', 'someone@example.test'],
          { env: environment() },
        );

        expect(cleanups.code).toBe(0);
        expect(revoke.code).toBe(0);
        expect(emergency.code).toBe(1);
        expect(emergency.stderr).toBe('No account matches.\n');
        // Only the server's lock: none of the three takes one.
        expect(await holders()).toBe(1);
      } finally {
        await server.stop();
      }
      expect(await holders()).toBe(0);
    });
  },
);
