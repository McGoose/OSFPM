import { asc, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import {
  loginChallenge,
  passkeyCredential,
  passwordCredential,
  recoveryCode,
  session,
  totpCredential,
} from '../db/schema/index.js';
import {
  createMigratedDatabase,
  interleave,
  testTargets,
} from '../db/test-support.js';
import type { Tx } from '../db/write.js';
import { useTestServerKeys } from '../keys/test-support.js';
import { AuthStateError } from './errors.js';
import {
  finishPasskeyRegistration,
  relyingPartyFor,
  renamePasskey,
  revokePasskey,
  startPasskeyRegistration,
} from './passkeys.js';
import { setPassword } from './password-service.js';
import { generateRecoveryCodes } from './recovery.js';
import {
  requireLiveSession,
  revokeSession,
  revokeUserSessions,
  type CallingSession,
} from './sessions.js';
import { lockUser } from './shared.js';
import {
  everyRowAsText,
  seedActiveUser,
  seedInstallation,
  seedPasskey,
  seedPassword,
  seedSession,
  seedTotp,
  seedUserWithStatus,
  softwareAuthenticator,
  totpCodeAt,
} from './test-support.js';
import { confirmTotp, enrolTotp, removeTotp } from './totp.js';

/**
 * A credential service reads the calling session again once it holds the person's
 * user row, so a request that was let in before the session ended changes nothing
 * (SEC-01a, SIGNIN-1). One case for each service that changes how a person signs in.
 */

const serverKeys = useTestServerKeys();

const T0 = new Date('2026-03-02T09:00:00.000Z');
const NOW = new Date('2026-03-02T10:00:00.000Z');
const PASSWORD = 'meadow-lantern-slow-river';
const NEW_PASSWORD = 'harbour-copper-quiet-orchard';
const RELYING_PARTY = relyingPartyFor('https://osfpm.example.test');

/** Every row of every table, sorted, so two snapshots compare without relying on row order. */
const snapshot = async (database: Database) =>
  (await everyRowAsText(database)).split('\n').sort();

/** What a call was refused with, or undefined when it went through. */
const refusalOf = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );

const expectSessionEnded = (error: unknown) => {
  expect(error).toBeInstanceOf(AuthStateError);
  expect((error as AuthStateError).reason).toBe('session-ended');
};

/** One service, set up for a person, and the call that makes it from the session given. */
type Prepared = {
  readonly userId: string;
  readonly run: (tx: Tx, sessionId: string) => Promise<unknown>;
  /** True when `value` is what the call answers when it went through. */
  readonly done: (value: unknown) => boolean;
};

type Case = {
  readonly name: string;
  readonly prepare: (database: Database) => Promise<Prepared>;
};

const ok = (value: unknown) => (value as { ok?: unknown }).ok === true;

const cases: readonly Case[] = [
  {
    name: 'generateRecoveryCodes',
    prepare: async (database) => {
      const userId = await seedActiveUser(database);
      return {
        userId,
        run: (tx, id) =>
          generateRecoveryCodes(tx, userId, { session: { id }, now: NOW }),
        done: (value) => Array.isArray(value) && value.length === 10,
      };
    },
  },
  {
    name: 'setPassword',
    prepare: async (database) => {
      const userId = await seedActiveUser(database);
      await seedPassword(database, userId, PASSWORD, { now: T0 });
      return {
        userId,
        run: (tx, id) =>
          setPassword(tx, {
            userId,
            newPassword: NEW_PASSWORD,
            currentPassword: PASSWORD,
            session: { id },
            now: NOW,
          }),
        done: ok,
      };
    },
  },
  {
    name: 'enrolTotp',
    prepare: async (database) => {
      const userId = await seedActiveUser(database);
      return {
        userId,
        run: (tx, id) =>
          enrolTotp(tx, userId, {
            session: { id },
            now: NOW,
            dataKeys: serverKeys().dataKeys,
          }),
        done: ok,
      };
    },
  },
  {
    name: 'confirmTotp',
    prepare: async (database) => {
      const userId = await seedActiveUser(database);
      const secret = await seedTotp(database, userId, {
        confirmed: false,
        dataKeys: serverKeys().dataKeys,
      });
      return {
        userId,
        run: (tx, id) =>
          confirmTotp(tx, {
            userId,
            code: totpCodeAt(secret, NOW),
            session: { id },
            now: NOW,
            dataKeys: serverKeys().dataKeys,
          }),
        done: ok,
      };
    },
  },
  {
    name: 'removeTotp',
    prepare: async (database) => {
      const userId = await seedActiveUser(database);
      await seedPassword(database, userId, PASSWORD, { now: T0 });
      await seedTotp(database, userId, {
        now: T0,
        dataKeys: serverKeys().dataKeys,
      });
      return {
        userId,
        run: (tx, id) =>
          removeTotp(tx, {
            userId,
            password: PASSWORD,
            session: { id },
            now: NOW,
          }),
        done: ok,
      };
    },
  },
  {
    name: 'startPasskeyRegistration',
    prepare: async (database) => {
      const userId = await seedActiveUser(database);
      return {
        userId,
        run: (tx, id) =>
          startPasskeyRegistration(tx, {
            userId,
            relyingParty: RELYING_PARTY,
            session: { id },
            now: NOW,
          }),
        done: (value) =>
          typeof (value as { challenge?: unknown }).challenge === 'string',
      };
    },
  },
  {
    name: 'finishPasskeyRegistration',
    prepare: async (database) => {
      const userId = await seedActiveUser(database);
      // Started without a session, as a system caller may, so that only the finish is under test.
      const started = await startPasskeyRegistration(database.db, {
        userId,
        relyingParty: RELYING_PARTY,
        now: NOW,
      });
      const response = softwareAuthenticator().register(started.options);
      return {
        userId,
        run: (tx, id) =>
          finishPasskeyRegistration(tx, {
            userId,
            relyingParty: RELYING_PARTY,
            challenge: started.challenge,
            response,
            session: { id },
            now: NOW,
          }),
        done: ok,
      };
    },
  },
  {
    name: 'renamePasskey',
    prepare: async (database) => {
      const userId = await seedActiveUser(database);
      const passkeyId = await seedPasskey(database, userId);
      return {
        userId,
        run: (tx, id) =>
          renamePasskey(tx, {
            userId,
            passkeyId,
            deviceName: 'Production office laptop',
            session: { id },
            now: NOW,
          }),
        done: (value) =>
          (value as { deviceName?: unknown } | null)?.deviceName ===
          'Production office laptop',
      };
    },
  },
  {
    name: 'revokePasskey',
    prepare: async (database) => {
      const userId = await seedActiveUser(database);
      // A password, so the passkey is not the person's last way to sign in.
      await seedPassword(database, userId, PASSWORD, { now: T0 });
      const passkeyId = await seedPasskey(database, userId);
      return {
        userId,
        run: (tx, id) =>
          revokePasskey(tx, {
            userId,
            passkeyId,
            session: { id },
            now: NOW,
          }),
        done: (value) => value === true,
      };
    },
  },
];

describe.each(testTargets)(
  'a credential service and the session it is made from, on $name',
  (target) => {
    let database: Database;
    let cleanup: () => Promise<void>;

    beforeAll(async () => {
      ({ database, cleanup } = await createMigratedDatabase(target));
      await seedInstallation(database);
    });
    afterAll(async () => {
      await cleanup();
    });

    const db = () => database.db;

    const sessionRow = async (id: string) =>
      (await db().select().from(session).where(eq(session.id, id)))[0]!;

    describe.each(cases)('$name', ({ prepare }) => {
      it('does its work for a session that is live', async () => {
        const { userId, run, done } = await prepare(database);
        const id = await seedSession(database, userId);
        expect(done(await run(db(), id))).toBe(true);
      });

      it('refuses a session that was revoked, and writes nothing', async () => {
        const { userId, run } = await prepare(database);
        const id = await seedSession(database, userId);
        await revokeSession(db(), id, { reason: 'admin-action', now: NOW });
        const before = await snapshot(database);

        expectSessionEnded(await refusalOf(run(db(), id)));

        expect(await snapshot(database)).toEqual(before);
      });

      it('refuses a session that has run out, and one of another person, and writes nothing', async () => {
        const { userId, run } = await prepare(database);
        const idle = await seedSession(database, userId, {
          idleExpiresAt: NOW,
        });
        const absolute = await seedSession(database, userId, {
          idleExpiresAt: NOW,
          absoluteExpiresAt: NOW,
        });
        const stranger = await seedActiveUser(database);
        const theirs = await seedSession(database, stranger);
        const before = await snapshot(database);

        for (const id of [idle, absolute, theirs, 'not-an-id']) {
          expectSessionEnded(await refusalOf(run(db(), id)));
        }

        expect(await snapshot(database)).toEqual(before);
      });
    });

    it('answers the scope the session has now', async () => {
      const userId = await seedActiveUser(database);
      const full = await seedSession(database, userId);
      const limited = await seedSession(database, userId, {
        method: 'recovery',
        scope: 'recovery',
      });
      expect(await requireLiveSession(db(), userId, full, NOW)).toBe('full');
      expect(await requireLiveSession(db(), userId, limited, NOW)).toBe(
        'recovery',
      );
    });

    describe('the scope the session has now decides what the change may do', () => {
      /** A person with a password, and a session whose stored scope is `scope`. */
      async function person(scope: 'full' | 'recovery') {
        const userId = await seedActiveUser(database);
        await seedPassword(database, userId, PASSWORD, { now: T0 });
        const id = await seedSession(database, userId, {
          method: scope === 'full' ? 'password' : 'recovery',
          scope,
        });
        return { userId, id };
      }

      it('asks a full session for the current password', async () => {
        const { userId, id } = await person('full');
        const result = await setPassword(db(), {
          userId,
          newPassword: NEW_PASSWORD,
          session: { id },
          now: NOW,
        });
        expect(result).toEqual({
          ok: false,
          reason: 'current-password-required',
        });
      });

      it('lets a recovery session set a password without one, and makes it full', async () => {
        const { userId, id } = await person('recovery');
        const result = await setPassword(db(), {
          userId,
          newPassword: NEW_PASSWORD,
          session: { id },
          now: NOW,
        });
        expect(result).toEqual({ ok: true });
        expect((await sessionRow(id)).scope).toBe('full');
      });

      it('makes a recovery session full when its authenticator is confirmed', async () => {
        const { userId, id } = await person('recovery');
        const secret = await seedTotp(database, userId, {
          confirmed: false,
          dataKeys: serverKeys().dataKeys,
        });
        const result = await confirmTotp(db(), {
          userId,
          code: totpCodeAt(secret, NOW),
          session: { id },
          now: NOW,
          dataKeys: serverKeys().dataKeys,
        });
        expect(result).toEqual({ ok: true });
        expect((await sessionRow(id)).scope).toBe('full');
      });

      it('makes a recovery session full when it adds a passkey', async () => {
        const { userId, id } = await person('recovery');
        const started = await startPasskeyRegistration(db(), {
          userId,
          relyingParty: RELYING_PARTY,
          session: { id },
          now: NOW,
        });
        const result = await finishPasskeyRegistration(db(), {
          userId,
          relyingParty: RELYING_PARTY,
          challenge: started.challenge,
          response: softwareAuthenticator().register(started.options),
          session: { id },
          now: NOW,
        });
        expect(result).toMatchObject({ ok: true });
        expect((await sessionRow(id)).scope).toBe('full');
      });
    });

    it('refuses new recovery codes to a disabled person, as the other services do', async () => {
      const userId = await seedUserWithStatus(database, 'disabled');
      const error = await refusalOf(
        generateRecoveryCodes(db(), userId, { now: NOW }),
      );
      expect(error).toBeInstanceOf(AuthStateError);
      expect((error as AuthStateError).reason).toBe('user-disabled');
      expect(
        await db()
          .select()
          .from(recoveryCode)
          .where(eq(recoveryCode.userId, userId)),
      ).toEqual([]);
    });
  },
);

describe('what a caller may say about the calling session', () => {
  // Held by `pnpm typecheck`: it fails here if one of these starts to accept a scope.
  // The value is a variable, not a literal, because that is how a route would pass
  // its whole session along by mistake.
  it('is its id: a scope is a type error', () => {
    type Finish = Parameters<typeof finishPasskeyRegistration>[1];
    const held = { id: 'a-session', scope: 'full' as const };
    // @ts-expect-error the shared type takes no scope
    const shared: CallingSession = held;
    // @ts-expect-error setPassword takes no scope
    const password: Parameters<typeof setPassword>[1]['session'] = held;
    // @ts-expect-error confirmTotp takes no scope
    const confirm: Parameters<typeof confirmTotp>[1]['session'] = held;
    // @ts-expect-error removeTotp takes no scope
    const remove: Parameters<typeof removeTotp>[1]['session'] = held;
    // @ts-expect-error finishPasskeyRegistration takes no scope
    const finish: Finish['session'] = held;

    expect([shared, password, confirm, remove, finish]).toHaveLength(5);
  });
});

const postgres = testTargets.find((target) => target.name === 'postgres');

/**
 * The same refusals when the revocation happens at the same moment, on two real
 * connections: the revoker holds the person's row `FOR UPDATE`, as every service that
 * ends sessions in bulk does, and the credential service waits for it before it
 * reads the session.
 */
describe.skipIf(postgres === undefined)(
  'a credential service racing a revocation of its session, on PostgreSQL',
  () => {
    let database: Database;
    let cleanup: () => Promise<void>;

    beforeAll(async () => {
      ({ database, cleanup } = await createMigratedDatabase(postgres!));
      await seedInstallation(database);
    });
    afterAll(async () => {
      await cleanup();
    });

    const raced = cases.filter(({ name }) =>
      ['generateRecoveryCodes', 'setPassword', 'renamePasskey'].includes(name),
    );

    /** Everything the person signs in with, in id order, so a change shows. */
    async function credentialsOf(userId: string) {
      const { db } = database;
      return {
        codes: await db
          .select()
          .from(recoveryCode)
          .where(eq(recoveryCode.userId, userId))
          .orderBy(asc(recoveryCode.id)),
        password: await db
          .select()
          .from(passwordCredential)
          .where(eq(passwordCredential.userId, userId)),
        totp: await db
          .select()
          .from(totpCredential)
          .where(eq(totpCredential.userId, userId)),
        passkeys: await db
          .select()
          .from(passkeyCredential)
          .where(eq(passkeyCredential.userId, userId))
          .orderBy(asc(passkeyCredential.id)),
        challenges: await db
          .select()
          .from(loginChallenge)
          .where(eq(loginChallenge.userId, userId))
          .orderBy(asc(loginChallenge.id)),
      };
    }

    // Ending one session takes no user lock: the session row's own lock is what
    // makes the credential service wait for it.
    it.each(cases)(
      '$name waits for a revoke of its own session alone, then refuses and writes nothing',
      async ({ prepare }) => {
        const { userId, run } = await prepare(database);
        const id = await seedSession(database, userId);
        const before = await credentialsOf(userId);

        const outcomes = await interleave(
          database.db,
          (tx) => revokeSession(tx, id, { reason: 'user-revoked', now: NOW }),
          (tx) => run(tx, id),
        );

        expect(outcomes[0].status).toBe('fulfilled');
        expectSessionEnded(
          outcomes[1].status === 'rejected' ? outcomes[1].reason : undefined,
        );
        expect(await credentialsOf(userId)).toEqual(before);
      },
    );

    // The lock order (CLAUDE.md, Data rules): the user row, then the session row. A
    // service that locked its session first could deadlock with one that ends sessions
    // in bulk, which holds the user row and then writes the session. A refusal alone
    // cannot show it, because the session read would wait for that write as well.
    it.each(cases)(
      '$name waits for the person’s row holding no lock on its session yet',
      async ({ prepare }) => {
        const { userId, run, done } = await prepare(database);
        const id = await seedSession(database, userId);

        const outcomes = await interleave(
          database.db,
          (tx) => lockUser(tx, userId, { strength: 'update' }),
          (tx) => run(tx, id),
          // Fails at once if the waiting service already holds the session row.
          () =>
            database.db.transaction((tx) =>
              tx
                .select({ id: session.id })
                .from(session)
                .where(eq(session.id, id))
                .for('update', { noWait: true }),
            ),
        );

        expect(
          outcomes[1].status === 'fulfilled' && done(outcomes[1].value),
        ).toBe(true);
      },
    );

    it.each(raced)(
      '$name waits for the revoker, then refuses and writes nothing of its own',
      async ({ prepare }) => {
        const { userId, run } = await prepare(database);
        const id = await seedSession(database, userId);
        const unchanged = async () => ({
          codes: (
            await database.db
              .select()
              .from(recoveryCode)
              .where(eq(recoveryCode.userId, userId))
          ).length,
          password: (
            await database.db
              .select({ hash: passwordCredential.hash })
              .from(passwordCredential)
              .where(eq(passwordCredential.userId, userId))
          ).map((row) => row.hash),
          names: (
            await database.db
              .select({ name: passkeyCredential.deviceName })
              .from(passkeyCredential)
              .where(eq(passkeyCredential.userId, userId))
          ).map((row) => row.name),
        });
        const before = await unchanged();

        const outcomes = await interleave(
          database.db,
          async (tx) => {
            await lockUser(tx, userId, { strength: 'update' });
            await revokeUserSessions(tx, userId, {
              reason: 'admin-action',
              now: NOW,
            });
          },
          (tx) => run(tx, id),
        );

        expect(outcomes[0].status).toBe('fulfilled');
        expectSessionEnded(
          outcomes[1].status === 'rejected' ? outcomes[1].reason : undefined,
        );
        expect(await unchanged()).toEqual(before);
      },
    );
  },
);
