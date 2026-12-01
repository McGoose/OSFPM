import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORIGIN, seedOrganisation, seedUser } from '../access/test-fixtures.js';
import type { Database } from '../db/client.js';
import { accessReset, auditEvent, invite } from '../db/schema/index.js';
import { createMigratedDatabase, testTargets } from '../db/test-support.js';
import {
  createAccessReset,
  createSystemAccessReset,
  inspectAccessReset,
  revokeAccessReset,
  useAccessReset,
} from './access-reset.js';
import { AccessResetInvalidError } from './access-reset-errors.js';
import { InviteInvalidError } from './invite-errors.js';
import { acceptInvite, createInvite, revokeInvite } from './invites.js';
import { AUTH_AUDIT } from './shared.js';
import {
  seedMembership,
  seedResetScene,
  type ResetScene,
} from './test-support.js';

/**
 * Using an admin reset link also ends the invites and reset links the person made,
 * because whoever took an account over may have left themselves a way back in
 * (SEC-01a, LINKS-1).
 */

const T0 = new Date('2026-03-02T09:00:00.000Z');
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

/** A time no other call uses, so a row can be told from the ones before it. */
let clock = 0;
const next = () => new Date(T0.getTime() + (clock += 1) * MINUTE);

/** What a call was refused with, or undefined when it went through. */
const refusalOf = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );

describe.each(testTargets)(
  'a used reset link and what the person had issued, on $name',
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

    const db = () => database.db;

    /** A new member of the organisation who may invite and reset, as the Administrator role holds both. */
    async function administrator(): Promise<string> {
      const userId = await seedUser(database);
      await seedMembership(database, scene.organisationId, userId, 'admin', [
        scene.roles.administrator,
      ]);
      return userId;
    }

    /** A new member of the organisation with no role. */
    async function member(): Promise<string> {
      const userId = await seedUser(database);
      await seedMembership(
        database,
        scene.organisationId,
        userId,
        'member',
        [],
      );
      return userId;
    }

    const inviteBy = (userId: string, now = next()) =>
      db().transaction((tx) =>
        createInvite(
          tx,
          { userId },
          scene.organisationId,
          { tier: 'member', roleIds: [], expiresInDays: 30 },
          now,
        ),
      );

    const linkBy = (creatorId: string, personId: string, now = next()) =>
      db().transaction((tx) =>
        createAccessReset(
          tx,
          { userId: creatorId },
          scene.organisationId,
          personId,
          {},
          now,
        ),
      );

    const inviteRow = async (id: string) =>
      (await db().select().from(invite).where(eq(invite.id, id)))[0]!;
    const linkRow = async (id: string) =>
      (await db().select().from(accessReset).where(eq(accessReset.id, id)))[0]!;

    /** The details of the `auth.access-reset-used` event of one link. */
    const usedDetails = async (resetId: string) =>
      (await db().select().from(auditEvent)).filter(
        (event) =>
          event.category === AUTH_AUDIT.accessResetUsed &&
          event.targetId === resetId,
      )[0]!.details;

    /** A reset link for `personId` made by the owner, used at once. */
    async function reset(personId: string, now = next()) {
      const made = await linkBy(scene.ownerId, personId, now);
      const when = next();
      await db().transaction((tx) => useAccessReset(tx, made.token, when));
      return { id: made.reset.id, when };
    }

    it('revokes, as the system, every live invite and reset link the person made, and only those', async () => {
      const taken = await administrator();
      const other = await administrator();

      const live = await inviteBy(taken);
      const revokedBefore = await inviteBy(taken);
      await db().transaction((tx) =>
        revokeInvite(
          tx,
          { userId: other },
          scene.organisationId,
          revokedBefore.invite.id,
          next(),
        ),
      );
      const expired = await db().transaction((tx) =>
        createInvite(
          tx,
          { userId: taken },
          scene.organisationId,
          { tier: 'member', roleIds: [], expiresInDays: 1 },
          new Date(T0.getTime() - 10 * DAY),
        ),
      );
      const accepted = await inviteBy(taken);
      await db().transaction((tx) =>
        acceptInvite(
          tx,
          accepted.token,
          {
            kind: 'new-account',
            account: {
              email: 'robin.demo@demopictures.example',
              displayName: 'Robin Demo',
            },
          },
          next(),
        ),
      );
      const theirs = await inviteBy(other);

      const liveLink = await linkBy(taken, await member());
      const endedPerson = await member();
      const endedLink = await linkBy(taken, endedPerson);
      await db().transaction((tx) =>
        revokeAccessReset(
          tx,
          { userId: other },
          scene.organisationId,
          endedPerson,
          next(),
        ),
      );
      const otherLink = await linkBy(other, await member());

      const before = {
        revokedBefore: await inviteRow(revokedBefore.invite.id),
        expired: await inviteRow(expired.invite.id),
        accepted: await inviteRow(accepted.invite.id),
        theirs: await inviteRow(theirs.invite.id),
        endedLink: await linkRow(endedLink.reset.id),
        otherLink: await linkRow(otherLink.reset.id),
      };

      const used = await reset(taken);

      expect(await inviteRow(live.invite.id)).toMatchObject({
        revokedAt: used.when,
        revokedBy: null,
        revokedBySystem: true,
        updatedAt: used.when,
        updatedBy: null,
        version: 2,
      });
      expect(await linkRow(liveLink.reset.id)).toMatchObject({
        revokedAt: used.when,
        revokedBy: null,
        revokedBySystem: true,
        updatedAt: used.when,
        updatedBy: null,
        version: 2,
      });
      expect({
        revokedBefore: await inviteRow(revokedBefore.invite.id),
        expired: await inviteRow(expired.invite.id),
        accepted: await inviteRow(accepted.invite.id),
        theirs: await inviteRow(theirs.invite.id),
        endedLink: await linkRow(endedLink.reset.id),
        otherLink: await linkRow(otherLink.reset.id),
      }).toEqual(before);
      expect(await usedDetails(used.id)).toMatchObject({
        invitesRevoked: 1,
        resetLinksRevoked: 1,
      });

      // The links no longer work.
      expect(
        await refusalOf(
          db().transaction((tx) =>
            acceptInvite(
              tx,
              live.token,
              {
                kind: 'new-account',
                account: {
                  email: 'kim.demo@demopictures.example',
                  displayName: 'Kim Demo',
                },
              },
              next(),
            ),
          ),
        ),
      ).toBeInstanceOf(InviteInvalidError);
      expect(
        await refusalOf(
          db().transaction((tx) =>
            inspectAccessReset(tx, liveLink.token, next()),
          ),
        ),
      ).toBeInstanceOf(AccessResetInvalidError);
    });

    it('counts none for a person who made none', async () => {
      const used = await reset(await member());
      expect(await usedDetails(used.id)).toMatchObject({
        invitesRevoked: 0,
        resetLinksRevoked: 0,
      });
    });

    it('revokes them after a link the system issued too, in every organisation the person made them in', async () => {
      const taken = await administrator();
      const here = await inviteBy(taken);
      const elsewhere = await seedOrganisation(database);
      // An invite made in another organisation, inserted directly as fixtures do.
      const [there] = await db()
        .insert(invite)
        .values({
          originServer: ORIGIN,
          organisationId: elsewhere.organisationId,
          tokenHash: 'fixture-invite-hash-elsewhere',
          tier: 'member',
          createdAt: T0,
          createdBy: taken,
          expiresAt: new Date(T0.getTime() + 30 * DAY),
        })
        .returning({ id: invite.id });

      const made = await db().transaction((tx) =>
        createSystemAccessReset(tx, scene.organisationId, taken, {}, next()),
      );
      if (!made.ok) throw new Error(`refused: ${made.reason}`);
      const when = next();
      await db().transaction((tx) => useAccessReset(tx, made.token, when));

      for (const id of [here.invite.id, there!.id]) {
        expect(await inviteRow(id)).toMatchObject({
          revokedAt: when,
          revokedBySystem: true,
        });
      }
      expect(await usedDetails(made.reset.id)).toMatchObject({
        invitesRevoked: 2,
      });
    });

    it('leaves them as they were when the use is refused', async () => {
      const taken = await administrator();
      const live = await inviteBy(taken);
      const made = await linkBy(scene.ownerId, taken);
      // The person joins another organisation, so the use is refused by rule 3.
      const elsewhere = await seedOrganisation(database);
      await seedMembership(
        database,
        elsewhere.organisationId,
        taken,
        'member',
        [],
      );

      expect(
        await refusalOf(
          db().transaction((tx) => useAccessReset(tx, made.token, next())),
        ),
      ).toBeInstanceOf(AccessResetInvalidError);

      expect(await inviteRow(live.invite.id)).toMatchObject({
        revokedAt: null,
        revokedBySystem: false,
      });
    });
  },
);

const postgres = testTargets.find((target) => target.name === 'postgres');

/**
 * A use never waits for a row another transaction holds: it holds the person's user
 * row, and a writer holding a user row never waits for an invite or a reset row
 * (CLAUDE.md, Data rules: lock order). The held rows are skipped.
 */
describe.skipIf(postgres === undefined)(
  'a used reset link and a row of the person’s that another transaction holds, on PostgreSQL',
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

    it('finishes without waiting, revokes the others and leaves the held rows live', async () => {
      const db = database.db;
      const taken = scene.adminId;
      const invitation = (now: Date) =>
        db.transaction((tx) =>
          createInvite(
            tx,
            { userId: taken },
            scene.organisationId,
            { tier: 'member', roleIds: [] },
            now,
          ),
        );
      const held = await invitation(next());
      const free = await invitation(next());
      const heldLink = await db.transaction((tx) =>
        createAccessReset(
          tx,
          { userId: taken },
          scene.organisationId,
          scene.plainId,
          {},
          next(),
        ),
      );
      const made = await db.transaction((tx) =>
        createAccessReset(
          tx,
          { userId: scene.ownerId },
          scene.organisationId,
          taken,
          {},
          next(),
        ),
      );
      const when = next();

      let use: Promise<unknown> | undefined;
      const first = await db.transaction(async (holder) => {
        await holder
          .select({ id: invite.id })
          .from(invite)
          .where(eq(invite.id, held.invite.id))
          .for('update');
        await holder
          .select({ id: accessReset.id })
          .from(accessReset)
          .where(eq(accessReset.id, heldLink.reset.id))
          .for('update');
        use = db.transaction((tx) => useAccessReset(tx, made.token, when));
        return Promise.race([
          use.then(
            () => 'finished',
            () => 'failed',
          ),
          new Promise<string>((resolve) =>
            setTimeout(() => resolve('waited'), 5_000),
          ),
        ]);
      });
      await use;

      expect(first).toBe('finished');
      const invites = await db.select().from(invite);
      expect(invites.find((row) => row.id === held.invite.id)!.revokedAt).toBe(
        null,
      );
      expect(
        invites.find((row) => row.id === free.invite.id)!.revokedAt,
      ).toEqual(when);
      const [link] = await db
        .select()
        .from(accessReset)
        .where(eq(accessReset.id, heldLink.reset.id));
      expect(link!.revokedAt).toBe(null);
    });
  },
);
