import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import { apiToken, auditEvent } from '../db/schema/index.js';
import { createMigratedDatabase, testTargets } from '../db/test-support.js';
import { setPassword } from './password-service.js';
import { generateRecoveryCodes, verifyRecoveryLogin } from './recovery.js';
import { AUTH_AUDIT } from './shared.js';
import {
  emailOf,
  seedActiveUser,
  seedApiToken,
  seedMembership,
  seedPassword,
  seedTokenScene,
  type TokenScene,
} from './test-support.js';

/**
 * A recovery-code sign-in and a replaced password end the person's personal API
 * tokens: a person who lost a way in, or changed it, must not keep a script that
 * still works for whoever read the old one (SEC-01a, SIGNIN-4).
 */

const T0 = new Date('2026-03-02T09:00:00.000Z');
const MINUTE = 60 * 1000;
const PASSWORD = 'meadow-lantern-slow-river';
const NEW_PASSWORD = 'harbour-copper-quiet-orchard';

/** A time no other call uses, so a row can be told from the ones before it. */
let clock = 0;
const next = () => new Date(T0.getTime() + (clock += 1) * MINUTE);

describe.each(testTargets)(
  'personal API tokens and a change of how a person signs in, on $name',
  (target) => {
    let database: Database;
    let cleanup: () => Promise<void>;
    let scene: TokenScene;

    beforeAll(async () => {
      ({ database, cleanup } = await createMigratedDatabase(target));
      scene = await seedTokenScene(database, T0);
    });
    afterAll(async () => {
      await cleanup();
    });

    const db = () => database.db;

    /** A member with two live tokens and one revoked before, and the ids of all three. */
    async function holder(
      options: { password?: boolean; mustChange?: boolean } = {},
    ) {
      const userId = await seedActiveUser(database);
      await seedMembership(
        database,
        scene.organisationId,
        userId,
        'member',
        [],
      );
      if (options.password !== false) {
        await seedPassword(database, userId, PASSWORD, {
          now: T0,
          mustChange: options.mustChange ?? false,
        });
      }
      const live = [
        (await seedApiToken(database, scene.organisationId, userId)).id,
        (await seedApiToken(database, scene.organisationId, userId)).id,
      ];
      const before = await seedApiToken(
        database,
        scene.organisationId,
        userId,
        { revokedAt: T0, revokeReason: 'manual', revokedBy: userId },
      );
      return { userId, live, before };
    }

    const tokenRow = async (id: string) =>
      (await db().select().from(apiToken).where(eq(apiToken.id, id)))[0]!;

    /** The `auth.api-tokens-revoked` events about one person. */
    const tokenEvents = async (userId: string) =>
      (await db().select().from(auditEvent)).filter(
        (event) =>
          event.category === AUTH_AUDIT.apiTokensRevoked &&
          event.targetId === userId,
      );

    /** What `holder` made is untouched: both live tokens live, the old one as it was, no event. */
    async function expectUntouched(person: Awaited<ReturnType<typeof holder>>) {
      for (const id of person.live) {
        expect((await tokenRow(id)).revokedAt).toBeNull();
      }
      expect(await tokenRow(person.before.id)).toEqual(person.before);
      expect(await tokenEvents(person.userId)).toEqual([]);
    }

    /** Both live tokens ended for `reason`, the old one as it was, and one event with the count. */
    async function expectEnded(
      person: Awaited<ReturnType<typeof holder>>,
      reason: 'recovery-used' | 'password-changed',
      when: Date,
    ) {
      for (const id of person.live) {
        expect(await tokenRow(id)).toMatchObject({
          revokedAt: when,
          revokeReason: reason,
          revokedBy: null,
        });
      }
      expect(await tokenRow(person.before.id)).toEqual(person.before);
      const events = await tokenEvents(person.userId);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        action: 'revoke-all',
        actorType: 'user',
        actorId: person.userId,
        targetType: 'user',
        occurredAt: when,
      });
      expect(events[0]!.details).toEqual({ reason, count: 2 });
    }

    describe('a recovery-code sign-in', () => {
      it('ends the person’s live tokens, as `recovery-used`, with one event, and no one else’s', async () => {
        const person = await holder();
        const other = await holder();
        const [code] = await generateRecoveryCodes(db(), person.userId, {
          now: next(),
        });
        const when = next();
        const result = await verifyRecoveryLogin(db(), {
          email: await emailOf(database, person.userId),
          code: code!,
          now: when,
        });
        expect(result.ok).toBe(true);
        await expectEnded(person, 'recovery-used', when);
        await expectUntouched(other);
      });

      it('ends none when the code is wrong', async () => {
        const person = await holder();
        await generateRecoveryCodes(db(), person.userId, { now: next() });
        const result = await verifyRecoveryLogin(db(), {
          email: await emailOf(database, person.userId),
          code: 'AAAA-AAAA-AAAA-AAAA',
          now: next(),
        });
        expect(result).toEqual({ ok: false });
        await expectUntouched(person);
      });

      it('writes no event for a person with no live token', async () => {
        const userId = await seedActiveUser(database);
        const [code] = await generateRecoveryCodes(db(), userId, {
          now: next(),
        });
        const result = await verifyRecoveryLogin(db(), {
          email: await emailOf(database, userId),
          code: code!,
          now: next(),
        });
        expect(result.ok).toBe(true);
        expect(await tokenEvents(userId)).toEqual([]);
      });
    });

    describe('setting a password', () => {
      it('ends the person’s live tokens when it replaces a password, as `password-changed`', async () => {
        const person = await holder();
        const when = next();
        expect(
          await setPassword(db(), {
            userId: person.userId,
            newPassword: NEW_PASSWORD,
            currentPassword: PASSWORD,
            now: when,
          }),
        ).toEqual({ ok: true });
        await expectEnded(person, 'password-changed', when);
      });

      it('ends them too when it replaces a password the person had to change', async () => {
        const person = await holder({ mustChange: true });
        const when = next();
        expect(
          await setPassword(db(), {
            userId: person.userId,
            newPassword: NEW_PASSWORD,
            now: when,
          }),
        ).toEqual({ ok: true });
        await expectEnded(person, 'password-changed', when);
      });

      it('ends none when it is the first password', async () => {
        const person = await holder({ password: false });
        expect(
          await setPassword(db(), {
            userId: person.userId,
            newPassword: NEW_PASSWORD,
            now: next(),
          }),
        ).toEqual({ ok: true });
        await expectUntouched(person);
      });

      it('ends none when it is refused', async () => {
        const person = await holder();
        for (const input of [
          { newPassword: NEW_PASSWORD, currentPassword: 'wrong-guess-here' },
          { newPassword: 'short', currentPassword: PASSWORD },
        ]) {
          const result = await setPassword(db(), {
            userId: person.userId,
            ...input,
            now: next(),
          });
          expect(result.ok).toBe(false);
        }
        await expectUntouched(person);
      });
    });
  },
);
