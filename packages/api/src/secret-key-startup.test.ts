import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUTH_AUDIT } from '@osfpm/core/src/auth/shared.js';
import {
  emailOf,
  markSetupComplete,
  seedActiveUser,
  seedInstallation,
  seedPassword,
  seedTotp,
  storedTotpSecret,
  totpCodeAt,
} from '@osfpm/core/src/auth/test-support.js';
import { createDatabase, type Database } from '@osfpm/core/src/db/client.js';
import { migrate } from '@osfpm/core/src/db/migrate.js';
import { auditEvent } from '@osfpm/core/src/db/schema/index.js';
import {
  testTargets,
  type TestTarget,
} from '@osfpm/core/src/db/test-support.js';
import {
  TEST_DATA_KEYS,
  testDataKeys,
  testSecretKey,
} from '@osfpm/core/src/keys/test-support.js';
import { API_PREFIX } from './api-version.js';
import { buildApp } from './app.js';
import type { Config } from './config.js';
import { resealSecretsAtStartup } from './secret-key-startup.js';
import { startServer } from './server.js';
import { runStartup, type StartupSteps } from './startup.js';
import { TEST_PUBLIC_ORIGIN } from './test-support.js';

/**
 * What the server does about its secret key when it starts (SIMPLIFY-1a): it
 * re-seals what the previous key sealed, counts what neither key opens and warns
 * once without stopping. The other start-up steps are swapped for ones that do
 * nothing, because they are not what is under test.
 */

const KEY_BEFORE = testSecretKey('before the rotation');
const KEY_AFTER = testSecretKey('after the rotation');
const RING_BEFORE = testDataKeys({ current: KEY_BEFORE });
const RING_AFTER = testDataKeys({ current: KEY_AFTER });
/** The ring of a server started with the new key and the old one as `OSFPM_SECRET_KEY_PREVIOUS`. */
const ROTATED = testDataKeys({ current: KEY_AFTER, previous: KEY_BEFORE });
/** What a wrong `OSFPM_SECRET_KEY` gives: neither key of the install. */
const WRONG = testDataKeys({ current: testSecretKey('a wrong key') });

/** The real re-seal step and nothing else. */
const STEPS: StartupSteps = {
  migrate: () => Promise.resolve(),
  syncPermissions: () => Promise.resolve(),
  resealSecrets: resealSecretsAtStartup,
};

describe.each(testTargets)(
  'the secret key at start-up on $name',
  (target: TestTarget) => {
    let created: Awaited<ReturnType<TestTarget['create']>>;
    let database: Database;
    let lines: string[];

    beforeEach(async () => {
      created = await target.create();
      database = created.database;
      await migrate(database);
      await seedInstallation(database);
      lines = [];
    });
    afterEach(async () => {
      await created.cleanup();
    });

    /** An app holding `ring`, which logs to `lines`. */
    const appWith = (ring: typeof RING_AFTER) =>
      buildApp({
        db: database,
        publicOrigin: TEST_PUBLIC_ORIGIN,
        dataKeys: ring,
        logger: {
          level: 'info',
          stream: { write: (line) => void lines.push(line) },
        },
      });
    const records = () =>
      lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const warnings = () => records().filter((record) => record.level === 40);
    const resealEvents = async () =>
      (await database.db.select().from(auditEvent)).filter(
        (event) => event.category === AUTH_AUDIT.totpSecretsResealed,
      );

    it('re-seals the secrets of the previous key, logs the count once, writes one event, and then needs no previous key', async () => {
      const first = await seedActiveUser(database);
      const second = await seedActiveUser(database);
      await seedTotp(database, first, { dataKeys: RING_BEFORE });
      await seedTotp(database, second, { dataKeys: RING_BEFORE });
      const app = appWith(ROTATED);
      try {
        await runStartup(app, { autoMigrate: false }, STEPS);

        // The server started, and said what it did, with a count and nobody's name.
        expect(
          (
            await app.inject({
              method: 'GET',
              url: `${API_PREFIX}/health/ready`,
            })
          ).statusCode,
        ).toBe(200);
        const said = records().filter(
          (record) => typeof record.resealed === 'number',
        );
        expect(said).toHaveLength(1);
        expect(said[0]).toMatchObject({ level: 30, resealed: 2 });
        expect(String(said[0]!.msg)).toContain('OSFPM_SECRET_KEY_PREVIOUS');
        expect(warnings()).toEqual([]);
        expect(await resealEvents()).toHaveLength(1);
        expect((await resealEvents())[0]!.details).toEqual({ count: 2 });
        for (const userId of [first, second]) {
          const stored = await storedTotpSecret(database, userId);
          expect(stored.split('.')[1]).toBe(RING_AFTER.currentKeyId);
          expect(lines.join('')).not.toContain(userId);
        }
      } finally {
        await app.close();
      }

      // The next start has the new key alone: nothing to re-seal, nothing to warn about.
      lines.length = 0;
      const next = appWith(RING_AFTER);
      try {
        await runStartup(next, { autoMigrate: false }, STEPS);
        expect(
          records().filter((record) => typeof record.resealed === 'number'),
        ).toEqual([]);
        expect(warnings()).toEqual([]);
        expect(await resealEvents()).toHaveLength(1);
      } finally {
        await next.close();
      }
    });

    it('starts with a wrong key, and says in one warning how many secrets cannot be opened and what to do, with no person and no key in it', async () => {
      const people = [
        await seedActiveUser(database),
        await seedActiveUser(database),
        await seedActiveUser(database),
      ];
      for (const userId of people) {
        await seedTotp(database, userId, { dataKeys: RING_BEFORE });
      }
      const stored = await Promise.all(
        people.map((userId) => storedTotpSecret(database, userId)),
      );
      const app = appWith(WRONG);
      try {
        await runStartup(app, { autoMigrate: false }, STEPS);

        // It starts.
        expect(
          (
            await app.inject({
              method: 'GET',
              url: `${API_PREFIX}/health/ready`,
            })
          ).statusCode,
        ).toBe(200);
        // One warning, with the count, the way out and the usual cause, and nothing else.
        const [warning, ...rest] = warnings();
        expect(rest).toEqual([]);
        expect(warning).toMatchObject({ level: 40, unopenable: 3 });
        const message = String(warning!.msg);
        expect(message).toContain('3 authenticator secrets cannot be opened');
        expect(message).toContain('passkey or a recovery code');
        expect(message).toContain('authenticator app again');
        expect(message).toContain('OSFPM_SECRET_KEY');
        const text = lines.join('');
        for (const userId of people) expect(text).not.toContain(userId);
        for (const value of stored) expect(text).not.toContain(value);
        for (const ring of [RING_BEFORE, RING_AFTER, WRONG]) {
          expect(text).not.toContain(ring.currentKeyId);
        }
        // Nothing was changed, and nothing was audited as re-sealed.
        expect(
          await Promise.all(
            people.map((userId) => storedTotpSecret(database, userId)),
          ),
        ).toEqual(stored);
        expect(await resealEvents()).toEqual([]);
      } finally {
        await app.close();
      }
    });

    it('says "secret", not "secrets", for one', async () => {
      await seedTotp(database, await seedActiveUser(database), {
        dataKeys: RING_BEFORE,
      });
      const app = appWith(WRONG);
      try {
        await runStartup(app, { autoMigrate: false }, STEPS);

        expect(String(warnings()[0]!.msg)).toContain(
          '1 authenticator secret cannot be opened',
        );
      } finally {
        await app.close();
      }
    });

    it('says nothing when every secret opens with the current key, or when there are none', async () => {
      await seedTotp(database, await seedActiveUser(database), {
        dataKeys: RING_AFTER,
      });
      const app = appWith(ROTATED);
      try {
        await runStartup(app, { autoMigrate: false }, STEPS);

        expect(warnings()).toEqual([]);
        expect(records().filter((record) => 'resealed' in record)).toEqual([]);
        expect(await resealEvents()).toEqual([]);
      } finally {
        await app.close();
      }
    });

    it('counts a secret that opens with the previous key and one that opens with neither separately', async () => {
      await seedTotp(database, await seedActiveUser(database), {
        dataKeys: RING_BEFORE,
      });
      await seedTotp(database, await seedActiveUser(database), {
        dataKeys: testDataKeys({ current: testSecretKey('another install') }),
      });
      const app = appWith(ROTATED);
      try {
        await runStartup(app, { autoMigrate: false }, STEPS);

        expect(
          records().find((record) => typeof record.resealed === 'number'),
        ).toMatchObject({ resealed: 1 });
        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]).toMatchObject({ unopenable: 1 });
      } finally {
        await app.close();
      }
    });
  },
);

/**
 * The whole server, with the real re-seal step: it starts with a key that opens no
 * secret, and a person whose authenticator secret it cannot open gets the one
 * answer a wrong code gets.
 */
describe('a server started with the wrong secret key', () => {
  const PASSWORD = 'harbour-warehouse-night-shoot';
  const ORIGIN = 'http://localhost:3000';

  it('starts, warns once, and answers a sign-in with that authenticator as a wrong code, with the reason totp-undecryptable', async () => {
    const lines: string[] = [];
    const config: Config = {
      database: {
        driver: 'postgres',
        // Never opened: the server is given an in-memory test database.
        url: 'postgres://osfpm:never-opened@127.0.0.1:1/osfpm',
      },
      dataKeys: TEST_DATA_KEYS,
      host: '127.0.0.1',
      port: 0,
      logLevel: 'info',
      publicOrigin: ORIGIN,
      autoMigrate: true,
      trustedProxies: [],
    };
    let person: { userId: string; email: string; secret: string } | undefined;
    const server = await startServer(config, {
      testDatabase: createDatabase({ driver: 'pglite' }),
      signals: new EventEmitter(),
      logStream: { write: (line) => void lines.push(line) },
      startupSteps: {
        // Migrates, then makes the state an install that lost its key is in: an
        // authenticator sealed with a key this server does not hold.
        migrate: async (db) => {
          await migrate(db);
          await seedInstallation(db);
          await markSetupComplete(db);
          const userId = await seedActiveUser(db);
          await seedPassword(db, userId, PASSWORD);
          const secret = await seedTotp(db, userId, { dataKeys: WRONG });
          person = { userId, email: await emailOf(db, userId), secret };
        },
        syncPermissions: () => Promise.resolve(),
        resealSecrets: resealSecretsAtStartup,
      },
    });
    try {
      await server.ready;
      const warned = lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((record) => record.level === 40);
      expect(warned).toHaveLength(1);
      expect(warned[0]).toMatchObject({ unopenable: 1 });

      const post = (path: string, payload: Record<string, unknown>) =>
        server.app.inject({
          method: 'POST',
          url: `${API_PREFIX}/auth${path}`,
          payload,
          headers: { origin: ORIGIN },
          remoteAddress: '10.9.0.1',
        });
      const password = await post('/login/password', {
        email: person!.email,
        password: PASSWORD,
      });
      expect(password.statusCode).toBe(200);
      const wrong = await post('/login/totp', {
        challenge: password.json<{ challenge: string }>().challenge,
        code: totpCodeAt(person!.secret, new Date()),
      });

      expect(wrong.statusCode).toBe(401);
      expect(wrong.json<{ code: string }>().code).toBe('sign-in-failed');
      expect(wrong.cookies).toEqual([]);
      const reasons = (await server.database.db.select().from(auditEvent))
        .filter(
          (event) =>
            event.category === AUTH_AUDIT.loginStepFailed &&
            event.targetId === person!.userId,
        )
        .map((event) => (event.details as { reason: string }).reason);
      expect(reasons).toEqual(['totp-undecryptable']);
    } finally {
      await server.stop();
    }
  }, 60_000);
});
