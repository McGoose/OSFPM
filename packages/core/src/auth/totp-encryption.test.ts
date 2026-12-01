import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import { auditEvent, totpCredential } from '../db/schema/index.js';
import { createMigratedDatabase, testTargets } from '../db/test-support.js';
import type { DataKeyRing } from '../keys/data-keys.js';
import {
  TEST_DATA_KEYS,
  TEST_SECRET_KEY,
  testDataKeys,
  testSecretKey,
} from '../keys/test-support.js';
import {
  consumeLoginChallenge,
  createLoginChallenge,
} from './login-challenge.js';
import { AUTH_AUDIT } from './shared.js';
import {
  everyRowAsText,
  seedActiveUser,
  seedInstallation,
  seedTotp,
  totpCodeAt,
} from './test-support.js';
import { confirmTotp, enrolTotp, verifyTotp } from './totp.js';

const T0 = new Date('2026-03-02T09:00:15.000Z');
const SECOND = 1000;
const at = (ms: number) => new Date(T0.getTime() + ms);
const SECRET_SHAPE = /^[A-Z2-7]{32}$/;

describe.each(testTargets)('TOTP secrets at rest on $name', (target) => {
  let database: Database;
  let cleanup: () => Promise<void>;
  const dataKeys: DataKeyRing = TEST_DATA_KEYS;

  beforeAll(async () => {
    ({ database, cleanup } = await createMigratedDatabase(target));
    await seedInstallation(database);
  });
  afterAll(async () => {
    await cleanup();
  });

  const db = () => database.db;
  const credentialOf = async (userId: string) =>
    (
      await db()
        .select()
        .from(totpCredential)
        .where(eq(totpCredential.userId, userId))
    )[0]!;
  const setSecret = (userId: string, secret: string) =>
    db()
      .update(totpCredential)
      .set({ secret })
      .where(eq(totpCredential.userId, userId));
  const failedSteps = async (userId: string) =>
    (await db().select().from(auditEvent)).filter(
      (event) =>
        event.category === AUTH_AUDIT.loginStepFailed &&
        event.targetId === userId,
    );

  /** A user with a confirmed, sealed authenticator; returns the base32 secret. */
  async function enrolledUser() {
    const userId = await seedActiveUser(database);
    const secret = await seedTotp(database, userId, { dataKeys, now: T0 });
    return { userId, secret };
  }

  it('stores the secret as v1.<key id>.<nonce>.<ciphertext>, with no base32 of it', async () => {
    const userId = await seedActiveUser(database);
    const result = await enrolTotp(db(), userId, { now: T0, dataKeys });
    if (!result.ok) throw new Error('not enrolled');

    const stored = (await credentialOf(userId)).secret;
    const parts = stored.split('.');
    expect(parts).toHaveLength(4);
    expect(parts.slice(0, 2)).toEqual(['v1', dataKeys.currentKeyId]);
    expect(stored).not.toContain(result.secret);
    // Nothing stores the base32 secret anywhere: only the sealed text.
    expect((await everyRowAsText(database)).split(result.secret)).toHaveLength(
      1,
    );
    // And what is shown to the person is the secret, once.
    expect(result.secret).toMatch(SECRET_SHAPE);
    expect(result.otpauthUri).toContain(`secret=${result.secret}`);
  });

  it('confirms with a code of the sealed secret, and signs in with it', async () => {
    const userId = await seedActiveUser(database);
    const result = await enrolTotp(db(), userId, { now: T0, dataKeys });
    if (!result.ok) throw new Error('not enrolled');

    expect(
      await confirmTotp(db(), {
        userId,
        code: totpCodeAt(result.secret, T0),
        now: T0,
        dataKeys,
      }),
    ).toEqual({ ok: true });
    // The confirmation used up the step of its code; the next step's code signs in.
    const { challenge } = await createLoginChallenge(db(), userId, {
      kind: 'totp',
      now: at(30 * SECOND),
    });
    const signedIn = await consumeLoginChallenge(db(), {
      challenge,
      code: totpCodeAt(result.secret, at(30 * SECOND)),
      now: at(30 * SECOND),
      dataKeys,
    });
    expect(signedIn.ok).toBe(true);
  });

  it('seals again with a new nonce when an unconfirmed secret is replaced, and the new secret works', async () => {
    const userId = await seedActiveUser(database);
    const first = await enrolTotp(db(), userId, { now: T0, dataKeys });
    const second = await enrolTotp(db(), userId, { now: at(SECOND), dataKeys });
    if (!first.ok || !second.ok) throw new Error('not enrolled');

    expect(second.secret).not.toBe(first.secret);
    expect(
      await confirmTotp(db(), {
        userId,
        code: totpCodeAt(first.secret, T0),
        now: T0,
        dataKeys,
      }),
    ).toEqual({ ok: false, reason: 'code-incorrect' });
    expect(
      await confirmTotp(db(), {
        userId,
        code: totpCodeAt(second.secret, at(2 * SECOND)),
        now: at(2 * SECOND),
        dataKeys,
      }),
    ).toEqual({ ok: true });
  });

  describe('a secret that cannot be opened', () => {
    it('does not open a ciphertext copied to another user’s row, because it is bound to its row', async () => {
      const owner = await enrolledUser();
      const other = await enrolledUser();
      await setSecret(other.userId, (await credentialOf(owner.userId)).secret);

      // The code is right for the copied secret; it must still not be accepted.
      expect(
        await verifyTotp(db(), other.userId, totpCodeAt(owner.secret, T0), {
          now: T0,
          dataKeys,
        }),
      ).toEqual({ ok: false, reason: 'secret-undecryptable' });
      // The row it was copied from still works.
      expect(
        (
          await verifyTotp(db(), owner.userId, totpCodeAt(owner.secret, T0), {
            now: T0,
            dataKeys,
          })
        ).ok,
      ).toBe(true);
    });

    it('gives the uniform sign-in failure with the reason totp-undecryptable for a secret sealed with another secret key', async () => {
      const { userId, secret } = await enrolledUser();
      const elsewhere = testDataKeys({ current: testSecretKey('elsewhere') });
      await setSecret(
        userId,
        elsewhere.encrypt(secret, `totp_credential:${userId}`),
      );
      const { challenge } = await createLoginChallenge(db(), userId, {
        kind: 'totp',
        now: T0,
      });

      const result = await consumeLoginChallenge(db(), {
        challenge,
        code: totpCodeAt(secret, T0),
        now: at(SECOND),
        dataKeys,
      });

      expect(result).toEqual({ ok: false });
      const [event] = await failedSteps(userId);
      expect(event).toMatchObject({
        actorType: 'system',
        details: { method: 'totp', reason: 'totp-undecryptable' },
      });
      // The reason only: no key id, no ciphertext, no secret, no code.
      const text = JSON.stringify(event);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(elsewhere.currentKeyId);
      expect(text).not.toContain(totpCodeAt(secret, T0));
    });

    it('does not count it as a wrong guess, so it never closes the account', async () => {
      const { userId, secret } = await enrolledUser();
      await setSecret(userId, 'v1.not.a.secret');
      for (let attempt = 0; attempt < 7; attempt += 1) {
        const { challenge } = await createLoginChallenge(db(), userId, {
          kind: 'totp',
          now: at(attempt * SECOND),
        });
        expect(
          await consumeLoginChallenge(db(), {
            challenge,
            code: totpCodeAt(secret, at(attempt * SECOND)),
            now: at(attempt * SECOND),
            dataKeys,
          }),
        ).toEqual({ ok: false });
      }
      const events = await failedSteps(userId);
      expect(events.map((event) => event.details)).toEqual(
        Array(7).fill({ method: 'totp', reason: 'totp-undecryptable' }),
      );
    });

    it('treats a secret that is still plain as no valid authenticator', async () => {
      const userId = await seedActiveUser(database);
      const secret = await seedTotp(database, userId, {
        dataKeys,
        now: T0,
        plain: true,
      });

      expect(
        await verifyTotp(db(), userId, totpCodeAt(secret, T0), {
          now: T0,
          dataKeys,
        }),
      ).toEqual({ ok: false, reason: 'secret-undecryptable' });
    });

    it('refuses to confirm a pending secret it cannot open, as a wrong code, and audits it as totp-undecryptable', async () => {
      const userId = await seedActiveUser(database);
      const secret = await seedTotp(database, userId, {
        dataKeys,
        now: T0,
        confirmed: false,
      });
      await setSecret(userId, 'v1.broken.broken.broken');

      expect(
        await confirmTotp(db(), {
          userId,
          code: totpCodeAt(secret, T0),
          now: T0,
          dataKeys,
        }),
      ).toEqual({ ok: false, reason: 'code-incorrect' });
      expect((await credentialOf(userId)).confirmedAt).toBeNull();

      // The trail says why, as it does for a sign-in: the actor is the person
      // making the request, the only id there is, and nothing else is in it.
      const events = await failedSteps(userId);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        category: AUTH_AUDIT.loginStepFailed,
        action: 'fail',
        actorType: 'user',
        actorId: userId,
        targetType: 'user',
        targetId: userId,
        occurredAt: T0,
        details: {
          method: 'totp',
          reason: 'totp-undecryptable',
          purpose: 'confirm',
        },
      });
      const text = JSON.stringify(events[0]);
      expect(text).not.toContain(secret);
      expect(text).not.toContain(totpCodeAt(secret, T0));
      expect(text).not.toContain('v1.broken');
    });

    it('writes no event for a wrong code on a pending secret it can open, and none for a code that is no code', async () => {
      const userId = await seedActiveUser(database);
      await seedTotp(database, userId, {
        dataKeys,
        now: T0,
        confirmed: false,
      });

      for (const code of ['000000', 'not a code']) {
        expect(
          await confirmTotp(db(), { userId, code, now: T0, dataKeys }),
        ).toEqual({ ok: false, reason: 'code-incorrect' });
      }

      expect(await failedSteps(userId)).toEqual([]);
    });

    it('audits an unopenable pending secret every time, whatever the code is, and never counts it as a wrong guess', async () => {
      const userId = await seedActiveUser(database);
      await seedTotp(database, userId, {
        dataKeys,
        now: T0,
        confirmed: false,
      });
      await setSecret(userId, 'v1.broken.broken.broken');

      for (const code of ['000000', 'not a code']) {
        expect(
          await confirmTotp(db(), { userId, code, now: T0, dataKeys }),
        ).toEqual({ ok: false, reason: 'code-incorrect' });
      }

      const events = await failedSteps(userId);
      expect(events).toHaveLength(2);
      expect(
        events.every(
          (event) =>
            (event.details as { reason: string }).reason ===
            'totp-undecryptable',
        ),
      ).toBe(true);
    });
  });

  it('opens what the previous key sealed, and seals new secrets with the current key', async () => {
    const { userId, secret } = await enrolledUser();
    // After a rotation the key that sealed the row is the previous key.
    const rotated = testDataKeys({
      current: testSecretKey('after the rotation'),
      previous: TEST_SECRET_KEY,
    });
    expect(rotated.currentKeyId).not.toBe(dataKeys.currentKeyId);

    // The old row still signs in, with the ring that holds both keys.
    expect(
      (
        await verifyTotp(db(), userId, totpCodeAt(secret, T0), {
          now: T0,
          dataKeys: rotated,
        })
      ).ok,
    ).toBe(true);
    // A new secret is sealed with the current key.
    const fresh = await seedActiveUser(database);
    const enrolled = await enrolTotp(db(), fresh, {
      now: T0,
      dataKeys: rotated,
    });
    if (!enrolled.ok) throw new Error('not enrolled');
    expect((await credentialOf(fresh)).secret.split('.')[1]).toBe(
      rotated.currentKeyId,
    );
    await confirmTotp(db(), {
      userId: fresh,
      code: totpCodeAt(enrolled.secret, T0),
      now: T0,
      dataKeys: rotated,
    });
    // A ring that only has the old key cannot open it.
    expect(
      await verifyTotp(
        db(),
        fresh,
        totpCodeAt(enrolled.secret, at(30 * SECOND)),
        {
          now: at(30 * SECOND),
          dataKeys,
        },
      ),
    ).toEqual({ ok: false, reason: 'secret-undecryptable' });
  });
});
