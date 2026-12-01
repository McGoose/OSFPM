import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import {
  auditEvent,
  installation,
  totpCredential,
} from '../db/schema/index.js';
import { createMigratedDatabase, testTargets } from '../db/test-support.js';
import { testDataKeys, testSecretKey } from '../keys/test-support.js';
import { AuthStateError } from './errors.js';
import { resealAtStartup } from './reseal-at-startup.js';
import { AUTH_AUDIT } from './shared.js';
import {
  everyRowAsText,
  seedActiveUser,
  seedInstallation,
  seedTotp,
  setStoredTotpSecret,
  storedTotpSecret,
  totpCodeAt,
} from './test-support.js';
import { countTotpSecrets, verifyTotp } from './totp.js';

const T0 = new Date('2026-03-02T09:00:15.000Z');
const T1 = new Date('2026-03-02T09:05:00.000Z');

/** The key a secret was sealed with before the rotation, and the one after it. */
const KEY_A = testSecretKey('before the rotation');
const KEY_B = testSecretKey('after the rotation');
const RING_A = testDataKeys({ current: KEY_A });
const RING_B = testDataKeys({ current: KEY_B });
/** The ring of a server that was started with the new key and the old one as the previous key. */
const ROTATED = testDataKeys({ current: KEY_B, previous: KEY_A });
/** A ring whose key is neither: what a wrong `OSFPM_SECRET_KEY` gives. */
const STRANGER = testDataKeys({ current: testSecretKey('a wrong key') });

/**
 * What start-up does about the secret key (SIMPLIFY-1a): re-seal what the previous
 * key sealed, count what neither key opens, take the `installation` row lock first.
 */
describe.each(testTargets)('re-sealing at start-up on $name', (target) => {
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

  const db = () => database.db;
  const resealedEvents = async () =>
    (await db().select().from(auditEvent)).filter(
      (event) => event.category === AUTH_AUDIT.totpSecretsResealed,
    );
  const rowOf = async (userId: string) =>
    (
      await db()
        .select()
        .from(totpCredential)
        .where(eq(totpCredential.userId, userId))
    )[0]!;

  it('re-seals a secret the previous key sealed with the current key, and a ring of the current key alone opens it afterwards', async () => {
    const userId = await seedActiveUser(database);
    const secret = await seedTotp(database, userId, {
      dataKeys: RING_A,
      now: T0,
    });
    const before = await storedTotpSecret(database, userId);
    // Before: the new key alone cannot open it, the rotated ring can.
    expect(
      await verifyTotp(db(), userId, totpCodeAt(secret, T0), {
        now: T0,
        dataKeys: RING_B,
      }),
    ).toEqual({ ok: false, reason: 'secret-undecryptable' });

    const result = await resealAtStartup(db(), { dataKeys: ROTATED, now: T1 });

    expect(result).toEqual({ resealed: 1, unopenable: 0 });
    const stored = await storedTotpSecret(database, userId);
    expect(stored).not.toBe(before);
    expect(stored.split('.')[1]).toBe(ROTATED.currentKeyId);
    expect(stored.split('.')[1]).toBe(RING_B.currentKeyId);
    // Only the secret and its time of change were rewritten.
    expect((await rowOf(userId)).updatedAt).toEqual(T1);
    // The same secret under the new key, bound to its row.
    expect(RING_B.decrypt(stored, `totp_credential:${userId}`)).toBe(secret);
    // Then the previous key can be removed: a ring of the new key alone signs in.
    expect(
      (
        await verifyTotp(db(), userId, totpCodeAt(secret, T0), {
          now: T0,
          dataKeys: RING_B,
        })
      ).ok,
    ).toBe(true);
  });

  it('writes one audit event, from the system, about the installation, with the count and nothing else', async () => {
    const people = [
      await seedActiveUser(database),
      await seedActiveUser(database),
    ];
    for (const userId of people) {
      await seedTotp(database, userId, { dataKeys: RING_A, now: T0 });
    }

    await resealAtStartup(db(), { dataKeys: ROTATED, now: T1 });

    const events = await resealedEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'reseal',
      actorType: 'system',
      actorId: null,
      targetType: 'installation',
      targetId: installationId,
      organisationId: null,
      occurredAt: T1,
      details: { count: 2 },
    });
    expect(Object.keys(events[0]!.details as object)).toEqual(['count']);
    const text = JSON.stringify(events);
    for (const userId of people) expect(text).not.toContain(userId);
    for (const key of [RING_A, RING_B]) {
      expect(text).not.toContain(key.currentKeyId);
    }
  });

  it('does nothing at the next start: no further rewrite, no further event', async () => {
    const userId = await seedActiveUser(database);
    await seedTotp(database, userId, { dataKeys: RING_A, now: T0 });
    await resealAtStartup(db(), { dataKeys: ROTATED, now: T1 });
    const stored = await rowOf(userId);

    const again = await resealAtStartup(db(), {
      dataKeys: ROTATED,
      now: new Date(T1.getTime() + 60_000),
    });

    expect(again).toEqual({ resealed: 0, unopenable: 0 });
    expect(await rowOf(userId)).toEqual(stored);
    expect(await resealedEvents()).toHaveLength(1);
  });

  it('writes nothing, and no event, when every secret is already sealed with the current key', async () => {
    const userId = await seedActiveUser(database);
    await seedTotp(database, userId, { dataKeys: RING_B, now: T0 });
    const before = await rowOf(userId);

    const result = await resealAtStartup(db(), { dataKeys: ROTATED, now: T1 });

    expect(result).toEqual({ resealed: 0, unopenable: 0 });
    expect(await rowOf(userId)).toEqual(before);
    expect(await resealedEvents()).toEqual([]);
  });

  it('re-seals a secret that is still unconfirmed, and keeps it unconfirmed', async () => {
    const userId = await seedActiveUser(database);
    await seedTotp(database, userId, {
      dataKeys: RING_A,
      now: T0,
      confirmed: false,
    });

    const result = await resealAtStartup(db(), { dataKeys: ROTATED, now: T1 });

    expect(result.resealed).toBe(1);
    const row = await rowOf(userId);
    expect(row.confirmedAt).toBeNull();
    expect(row.secret.split('.')[1]).toBe(RING_B.currentKeyId);
  });

  it('counts what neither key opens and leaves it exactly as it is: another key, a plain value, a value copied to another row', async () => {
    const [first, second, stranger, plain, copyOwner, copy] = [
      await seedActiveUser(database),
      await seedActiveUser(database),
      await seedActiveUser(database),
      await seedActiveUser(database),
      await seedActiveUser(database),
      await seedActiveUser(database),
    ] as [string, string, string, string, string, string];
    await seedTotp(database, first, { dataKeys: RING_A, now: T0 });
    await seedTotp(database, second, { dataKeys: RING_A, now: T0 });
    await seedTotp(database, stranger, { dataKeys: STRANGER, now: T0 });
    await seedTotp(database, plain, {
      dataKeys: RING_A,
      now: T0,
      plain: true,
    });
    await seedTotp(database, copyOwner, { dataKeys: RING_A, now: T0 });
    await seedTotp(database, copy, { dataKeys: RING_A, now: T0 });
    // A value sealed for one row, put on another: bound to its row, so it does not open.
    await setStoredTotpSecret(
      database,
      copy,
      await storedTotpSecret(database, copyOwner),
    );
    const untouched = {
      stranger: await rowOf(stranger),
      plain: await rowOf(plain),
      copy: await rowOf(copy),
    };

    const result = await resealAtStartup(db(), { dataKeys: ROTATED, now: T1 });

    // The two that opened (and the owner of the copied value) are re-sealed; three do not open.
    expect(result).toEqual({ resealed: 3, unopenable: 3 });
    // One count of "cannot be opened": `info` and `doctor` count the same ones, now
    // that the three are left as they are.
    expect(await countTotpSecrets(db(), ROTATED)).toEqual({
      stored: 6,
      unopenable: result.unopenable,
    });
    expect(await rowOf(stranger)).toEqual(untouched.stranger);
    expect(await rowOf(plain)).toEqual(untouched.plain);
    expect(await rowOf(copy)).toEqual(untouched.copy);
    const [event, ...rest] = await resealedEvents();
    expect(rest).toEqual([]);
    expect(event!.details).toEqual({ count: 3 });
  });

  it('counts every secret as one that cannot be opened when the key is wrong, writes no event, and changes no row', async () => {
    const people = [
      await seedActiveUser(database),
      await seedActiveUser(database),
    ];
    for (const userId of people) {
      await seedTotp(database, userId, { dataKeys: RING_A, now: T0 });
    }
    const before = await db().select().from(totpCredential);

    const result = await resealAtStartup(db(), { dataKeys: STRANGER, now: T1 });

    expect(result).toEqual({ resealed: 0, unopenable: 2 });
    expect(await resealedEvents()).toEqual([]);
    expect(await db().select().from(totpCredential)).toEqual(before);
  });

  it('has nothing to count with no authenticator secrets at all', async () => {
    expect(await resealAtStartup(db(), { dataKeys: ROTATED, now: T1 })).toEqual(
      { resealed: 0, unopenable: 0 },
    );
    expect(await resealedEvents()).toEqual([]);
  });

  it('stops with an auth error when there is no installation row yet, and re-seals nothing', async () => {
    const userId = await seedActiveUser(database);
    await seedTotp(database, userId, { dataKeys: RING_A, now: T0 });
    const before = await storedTotpSecret(database, userId);
    await db().delete(installation);

    await expect(
      resealAtStartup(db(), { dataKeys: ROTATED, now: T1 }),
    ).rejects.toThrow(AuthStateError);

    expect(await storedTotpSecret(database, userId)).toBe(before);
  });

  it('takes the whole step back when the transaction around it does not commit', async () => {
    const userId = await seedActiveUser(database);
    await seedTotp(database, userId, { dataKeys: RING_A, now: T0 });
    const before = await storedTotpSecret(database, userId);

    await expect(
      db().transaction(async (tx) => {
        await resealAtStartup(tx, { dataKeys: ROTATED, now: T1 });
        throw new Error('after the step');
      }),
    ).rejects.toThrow('after the step');

    expect(await storedTotpSecret(database, userId)).toBe(before);
    expect(await resealedEvents()).toEqual([]);
  });

  it('keeps every key, secret and key id out of the audit trail', async () => {
    const userId = await seedActiveUser(database);
    const secret = await seedTotp(database, userId, {
      dataKeys: RING_A,
      now: T0,
    });
    await resealAtStartup(db(), { dataKeys: ROTATED, now: T1 });

    const events = JSON.stringify(await db().select().from(auditEvent));

    expect(events).not.toContain(secret);
    expect(events).not.toContain(await storedTotpSecret(database, userId));
    for (const ring of [RING_A, RING_B]) {
      expect(events).not.toContain(ring.currentKeyId);
    }
    for (const key of [KEY_A, KEY_B]) {
      expect(events).not.toContain(key.toString('base64'));
      expect(events).not.toContain(key.toString('hex'));
    }
    // And the secret is in no row as base32, before or after.
    expect((await everyRowAsText(database)).split(secret)).toHaveLength(1);
  });

  it.skipIf(target.name !== 'postgres')(
    'waits for the installation row lock, so servers that start together take turns',
    async () => {
      const userId = await seedActiveUser(database);
      await seedTotp(database, userId, { dataKeys: RING_A, now: T0 });
      let release!: () => void;
      const released = new Promise<void>((done) => {
        release = done;
      });
      let holding!: () => void;
      const isHolding = new Promise<void>((done) => {
        holding = done;
      });
      // Another server, in the middle of its own start-up step, holds the row.
      const holder = db().transaction(async (tx) => {
        await tx
          .select({ id: installation.id })
          .from(installation)
          .for('update');
        holding();
        await released;
      });
      await isHolding;

      let finished = false;
      const waiting = db()
        .transaction((tx) =>
          resealAtStartup(tx, { dataKeys: ROTATED, now: T1 }),
        )
        .then((result) => {
          finished = true;
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 400));
      const whileHeld = finished;
      release();
      await holder;
      const result = await waiting;

      expect(whileHeld).toBe(false);
      expect(result).toEqual({ resealed: 1, unopenable: 0 });
    },
  );
});
