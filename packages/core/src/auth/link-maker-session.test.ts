import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUser } from '../access/test-fixtures.js';
import type { Database } from '../db/client.js';
import { accessReset, invite, session } from '../db/schema/index.js';
import {
  createMigratedDatabase,
  interleave,
  testTargets,
} from '../db/test-support.js';
import type { Tx } from '../db/write.js';
import { createAccessReset, useAccessReset } from './access-reset.js';
import { AuthStateError } from './errors.js';
import { createInvite } from './invites.js';
import { revokeSession } from './sessions.js';
import { lockUser } from './shared.js';
import {
  everyRowAsText,
  seedMembership,
  seedResetScene,
  seedSession,
  type ResetScene,
} from './test-support.js';

/**
 * Making an invite or a reset link reads the maker's session again under the maker's
 * user row, so a request that was let in before the session ended makes no new way
 * in: the case is an admin reset used for a hijacked account while the attacker's
 * request is on the way (SEC-01a, LINKS-1).
 */

const T0 = new Date('2026-03-02T09:00:00.000Z');
const NOW = new Date('2026-03-02T10:00:00.000Z');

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

/** A new administrator, who may invite and reset. */
async function administrator(
  database: Database,
  scene: ResetScene,
): Promise<string> {
  const userId = await seedUser(database);
  await seedMembership(database, scene.organisationId, userId, 'admin', [
    scene.roles.administrator,
  ]);
  return userId;
}

type Maker = {
  readonly name: string;
  /** Answers the call that makes it, for `makerId`, from the session when one is given. */
  readonly prepare: (
    database: Database,
    scene: ResetScene,
    makerId: string,
  ) => Promise<(tx: Tx, sessionId?: string) => Promise<unknown>>;
};

const sessionOf = (sessionId: string | undefined) =>
  sessionId === undefined ? {} : { session: { id: sessionId } };

const makers: readonly Maker[] = [
  {
    name: 'createInvite',
    prepare: (_database, scene, makerId) =>
      Promise.resolve((tx: Tx, sessionId?: string) =>
        createInvite(
          tx,
          { userId: makerId, ...sessionOf(sessionId) },
          scene.organisationId,
          { tier: 'member', roleIds: [] },
          NOW,
        ),
      ),
  },
  {
    name: 'createAccessReset',
    prepare: async (database, scene, makerId) => {
      const personId = await seedUser(database);
      await seedMembership(
        database,
        scene.organisationId,
        personId,
        'member',
        [],
      );
      return (tx: Tx, sessionId?: string) =>
        createAccessReset(
          tx,
          { userId: makerId, ...sessionOf(sessionId) },
          scene.organisationId,
          personId,
          {},
          NOW,
        );
    },
  },
];

/** What the maker has made, invites and reset links. */
const madeBy = async (database: Database, makerId: string) => ({
  invites: await database.db
    .select({ id: invite.id })
    .from(invite)
    .where(eq(invite.createdBy, makerId)),
  links: await database.db
    .select({ id: accessReset.id })
    .from(accessReset)
    .where(eq(accessReset.createdBy, makerId)),
});

describe.each(testTargets)(
  'making a way in and the session it is made from, on $name',
  (target) => {
    let database: Database;
    let cleanup: () => Promise<void>;
    let scene: ResetScene;

    beforeAll(async () => {
      ({ database, cleanup } = await createMigratedDatabase(target));
      scene = await seedResetScene(database, T0);
    });
    afterAll(async () => {
      await cleanup();
    });

    describe.each(makers)('$name', ({ prepare }) => {
      it('goes through for a live session, and for a caller with none', async () => {
        const makerId = await administrator(database, scene);
        const make = await prepare(database, scene, makerId);
        const id = await seedSession(database, makerId);
        await database.db.transaction((tx) => make(tx, id));
        const other = await prepare(database, scene, makerId);
        await database.db.transaction((tx) => other(tx));
        const made = await madeBy(database, makerId);
        expect(made.invites.length + made.links.length).toBe(2);
      });

      it('refuses a session that ended, ran out or is another person’s, and writes nothing', async () => {
        const makerId = await administrator(database, scene);
        const make = await prepare(database, scene, makerId);
        const revoked = await seedSession(database, makerId);
        await revokeSession(database.db, revoked, {
          reason: 'admin-action',
          now: NOW,
        });
        const expired = await seedSession(database, makerId, {
          idleExpiresAt: NOW,
        });
        const stranger = await seedUser(database);
        const theirs = await seedSession(database, stranger);
        const before = await snapshot(database);

        for (const id of [revoked, expired, theirs]) {
          expectSessionEnded(
            await refusalOf(database.db.transaction((tx) => make(tx, id))),
          );
        }

        expect(await snapshot(database)).toEqual(before);
      });
    });
  },
);

const postgres = testTargets.find((target) => target.name === 'postgres');

/** The same, when the session ends at the same moment, on two real connections. */
describe.skipIf(postgres === undefined)(
  'making a way in while the maker’s session ends, on PostgreSQL',
  () => {
    let database: Database;
    let cleanup: () => Promise<void>;
    let scene: ResetScene;

    beforeAll(async () => {
      ({ database, cleanup } = await createMigratedDatabase(postgres!));
      scene = await seedResetScene(database, T0);
    });
    afterAll(async () => {
      await cleanup();
    });

    describe.each(makers)('$name', ({ prepare }) => {
      it('waits for the use of the maker’s reset link, then refuses and makes nothing', async () => {
        const makerId = await administrator(database, scene);
        const make = await prepare(database, scene, makerId);
        const id = await seedSession(database, makerId);
        const link = await database.db.transaction((tx) =>
          createAccessReset(
            tx,
            { userId: scene.ownerId },
            scene.organisationId,
            makerId,
            {},
            T0,
          ),
        );

        const outcomes = await interleave(
          database.db,
          (tx) => useAccessReset(tx, link.token, NOW),
          (tx) => make(tx, id),
        );

        expect(outcomes[0].status).toBe('fulfilled');
        expectSessionEnded(
          outcomes[1].status === 'rejected' ? outcomes[1].reason : undefined,
        );
        expect(await madeBy(database, makerId)).toEqual({
          invites: [],
          links: [],
        });
      });

      // The maker's row, then the session row (CLAUDE.md, Data rules: lock order).
      it('waits for the maker’s row holding no lock on their session yet', async () => {
        const makerId = await administrator(database, scene);
        const make = await prepare(database, scene, makerId);
        const id = await seedSession(database, makerId);

        const outcomes = await interleave(
          database.db,
          (tx) => lockUser(tx, makerId, { strength: 'update' }),
          (tx) => make(tx, id),
          () =>
            database.db.transaction((tx) =>
              tx
                .select({ id: session.id })
                .from(session)
                .where(eq(session.id, id))
                .for('update', { noWait: true }),
            ),
        );

        expect(outcomes[1].status).toBe('fulfilled');
      });

      it('waits for a revoke of that session alone, then refuses and makes nothing', async () => {
        const makerId = await administrator(database, scene);
        const make = await prepare(database, scene, makerId);
        const id = await seedSession(database, makerId);

        const outcomes = await interleave(
          database.db,
          (tx) => revokeSession(tx, id, { reason: 'logout', now: NOW }),
          (tx) => make(tx, id),
        );

        expect(outcomes[0].status).toBe('fulfilled');
        expectSessionEnded(
          outcomes[1].status === 'rejected' ? outcomes[1].reason : undefined,
        );
        expect(await madeBy(database, makerId)).toEqual({
          invites: [],
          links: [],
        });
      });
    });
  },
);
