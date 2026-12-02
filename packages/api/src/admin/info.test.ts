import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { seedOrganisation } from '@osfpm/core/src/access/test-fixtures.js';
import {
  markSetupComplete,
  markUserDeleted,
  seedActiveUser,
  seedInstallation,
  seedTotp,
  seedUserWithStatus,
} from '@osfpm/core/src/auth/test-support.js';
import type { Database } from '@osfpm/core/src/db/client.js';
import { migrate } from '@osfpm/core/src/db/migrate.js';
import {
  installation,
  totpCredential,
  user,
} from '@osfpm/core/src/db/schema/index.js';
import {
  createMigratedDatabase,
  testTargets,
} from '@osfpm/core/src/db/test-support.js';
import {
  TEST_DATA_KEYS,
  TEST_SECRET_KEY_BASE64,
  testDataKeys,
  testSecretKey,
} from '@osfpm/core/src/keys/test-support.js';
import { PACKAGE_VERSION } from '../package-info.js';
import {
  adminEnvironment,
  auditEventsOf,
  DATABASE_URL_PARTS,
  partialMigrations,
  runCommand,
} from './test-support.js';

const T0 = new Date('2026-03-02T09:00:00.000Z');

describe.each(testTargets)('the admin command info on $name', (target) => {
  let database: Database;
  let cleanup: () => Promise<void>;
  let installationId: string;

  beforeEach(async () => {
    ({ database, cleanup } = await createMigratedDatabase(target));
    installationId = await seedInstallation(database);
  });
  afterEach(async () => {
    await cleanup();
  });

  const run = (...argv: string[]) => runWith({}, ...argv);
  /** Runs a command with more settings: another secret key, say. */
  const runWith = (environment: Record<string, string>, ...argv: string[]) =>
    runCommand(argv, {
      env: adminEnvironment(environment),
      database,
      now: () => T0,
    });

  /** Four kinds of user and secret, one organisation, setup complete. Returns what a name or an address would have been. */
  async function populate() {
    const stranger = testDataKeys({ current: testSecretKey('stranger') });
    const dataKeys = TEST_DATA_KEYS;
    const a = await seedActiveUser(database);
    const b = await seedActiveUser(database);
    const invited = await seedUserWithStatus(database, 'invited');
    const disabled = await seedUserWithStatus(database, 'disabled');
    const gone = await seedActiveUser(database);
    await markUserDeleted(database, gone, T0);
    await seedTotp(database, a, { dataKeys, now: T0 });
    await seedTotp(database, b, { dataKeys, now: T0, confirmed: false });
    await seedTotp(database, invited, { dataKeys, now: T0, plain: true });
    // Sealed with a key this server does not hold.
    await seedTotp(database, disabled, { dataKeys: stranger, now: T0 });
    await seedOrganisation(database);
    await markSetupComplete(database, T0);
  }

  it('prints what the installation holds, as text, and exits 0', async () => {
    await populate();

    const { code, stdout, stderr } = await run('info');

    expect(code).toBe(0);
    expect(stderr).toBe('');
    const lines = stdout.trimEnd().split('\n');
    expect(lines[0]).toBe(`OSFPM ${PACKAGE_VERSION}`);
    expect(lines).toContain(`Installation id: ${installationId}`);
    expect(lines).toContain(`Setup: complete since ${T0.toISOString()}`);
    // No identity key and no key files: the server has neither any more.
    expect(stdout).not.toMatch(/identity|key file/i);
    expect(lines).toContain(
      'Authenticator secrets: 4 stored, 2 cannot be opened',
    );
    expect(lines).toContain('Organisations: 1');
    expect(lines).toContain(
      'Users: 2 active, 1 invited, 1 disabled, 1 deleted',
    );
    expect(lines.find((line) => line.startsWith('Migrations: '))).toMatch(
      /^Migrations: \d+ applied, 0 pending$/,
    );
  });

  it('names no database driver, in text or in JSON: it can only be PostgreSQL (SIMPLIFY-1b)', async () => {
    const text = await run('info');
    const json = await run('info', '--json');

    expect(text.code).toBe(0);
    expect(text.stdout).not.toMatch(/^Database:/m);
    expect(text.stdout).not.toMatch(/pglite|postgres/i);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).not.toHaveProperty('database');
    expect(json.stdout).not.toMatch(/driver|pglite|postgres/i);
  });

  it('prints the same facts as JSON with --json, in a shape that does not change', async () => {
    await populate();

    const { code, stdout, stderr } = await run('info', '--json');

    expect(code).toBe(0);
    expect(stderr).toBe('');
    const report = JSON.parse(stdout) as Record<string, unknown>;
    expect(Object.keys(report)).toEqual([
      'command',
      'product',
      'version',
      'installationId',
      'migrations',
      'setup',
      'totpSecrets',
      'organisations',
      'users',
    ]);
    const { migrations, ...rest } = report;
    expect(migrations).toMatchObject({ pending: 0 });
    expect((migrations as { applied: number }).applied).toBeGreaterThan(30);
    expect(rest).toEqual({
      command: 'info',
      product: 'OSFPM',
      version: PACKAGE_VERSION,
      installationId,
      setup: { complete: true, completedAt: T0.toISOString() },
      totpSecrets: { stored: 4, unopenable: 2 },
      organisations: 1,
      users: { invited: 1, active: 2, disabled: 1, deleted: 1 },
    });
  });

  it('writes one admin.command-run event, from the system, with the counts, and changes nothing else', async () => {
    await populate();
    const before = {
      secrets: await database.db.select().from(totpCredential),
      installation: await database.db.select().from(installation),
      users: await database.db
        .select({ id: user.id, status: user.status })
        .from(user),
    };

    await run('info');

    const events = await auditEventsOf(database, 'admin.command-run');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'run',
      actorType: 'system',
      actorId: null,
      targetType: 'installation',
      targetId: installationId,
      occurredAt: T0,
      details: {
        command: 'info',
        outcome: 'completed',
        stored: 4,
        unopenable: 2,
        organisations: 1,
        users: 4,
      },
    });
    expect({
      secrets: await database.db.select().from(totpCredential),
      installation: await database.db.select().from(installation),
      users: await database.db
        .select({ id: user.id, status: user.status })
        .from(user),
    }).toEqual(before);
  });

  it('prints no name, address, key, key id, secret or database address, in the text, the JSON, the log of errors or the audit event', async () => {
    await populate();
    const people = await database.db
      .select({ email: user.email, displayName: user.displayName })
      .from(user);
    const stored = await database.db
      .select({ secret: totpCredential.secret })
      .from(totpCredential);
    const outputs = [
      await run('info'),
      await run('info', '--json'),
      await run('info', '--help'),
    ];
    const everything = [
      ...outputs.map((output) => output.stdout + output.stderr),
      JSON.stringify(await auditEventsOf(database, 'admin.command-run')),
    ].join('\n');

    expect(people.length).toBeGreaterThan(3);
    for (const person of people) {
      expect(everything).not.toContain(person.email);
      expect(everything).not.toContain(person.displayName);
    }
    for (const { secret } of stored) expect(everything).not.toContain(secret);
    expect(everything).not.toContain(TEST_DATA_KEYS.currentKeyId);
    expect(everything).not.toContain(TEST_SECRET_KEY_BASE64);
    expect(everything).not.toContain('PRIVATE KEY');
    for (const part of DATABASE_URL_PARTS) {
      expect(everything).not.toContain(part);
    }
  });

  it('counts every secret as one that cannot be opened when the secret key is another one', async () => {
    await populate();

    const { code, stdout } = await runWith(
      { OSFPM_SECRET_KEY: testSecretKey('another key').toString('base64') },
      'info',
      '--json',
    );

    expect(code).toBe(0);
    const report = JSON.parse(stdout) as { totpSecrets: unknown };
    expect(report.totpSecrets).toEqual({ stored: 4, unopenable: 4 });
  });

  it('counts a secret that the previous key sealed as one that opens while OSFPM_SECRET_KEY_PREVIOUS is set', async () => {
    await populate();
    const rotated = {
      OSFPM_SECRET_KEY: testSecretKey('after the rotation').toString('base64'),
      OSFPM_SECRET_KEY_PREVIOUS: TEST_SECRET_KEY_BASE64,
    };

    const { stdout } = await runWith(rotated, 'info', '--json');

    // The two sealed with the test key open with it as the previous key; the one
    // sealed with a stranger's key and the one that is not sealed still do not.
    expect(
      (JSON.parse(stdout) as { totpSecrets: unknown }).totpSecrets,
    ).toEqual({ stored: 4, unopenable: 2 });
  });

  it('works on a database no server has started on: no installation, nothing counted', async () => {
    await database.db.delete(installation);

    const { code, stdout } = await run('info', '--json');

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      installationId: null,
      setup: { complete: false, completedAt: null },
      organisations: 0,
    });
    const [event] = await auditEventsOf(database, 'admin.command-run');
    expect(event).toMatchObject({ targetType: null, targetId: null });
  });
});

describe.each(testTargets)(
  'the admin command line with migrations pending on $name',
  (target) => {
    let database: Database;
    let cleanup: () => Promise<void>;
    let partial: { folder: string; root: string };

    beforeEach(async () => {
      ({ database, cleanup } = await target.create());
      // Far enough for the audit log to exist, so that "nothing was written" can be looked at.
      partial = partialMigrations(30);
      await migrate(database, partial.folder);
    });
    afterEach(async () => {
      await cleanup();
      rmSync(partial.root, { recursive: true, force: true });
    });

    it('refuses info, tells the operator to start the server, and writes nothing', async () => {
      const { code, stdout, stderr } = await runCommand(['info'], {
        env: adminEnvironment(),
        database,
        now: () => T0,
      });

      expect(code).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toMatch(/migrations? that (is|are) not applied yet/);
      expect(stderr).toContain('Start the server once');
      expect(await auditEventsOf(database, 'admin.command-run')).toEqual([]);
    });
  },
);
