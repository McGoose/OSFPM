import type { Tx } from '../db/write.js';
import { installation } from '../db/schema/index.js';
import type { DataKeyRing } from '../keys/data-keys.js';
import { AuthStateError } from './errors.js';
import { AUTH_AUDIT, guardedAuth, recordAuthAudit } from './shared.js';
import { resealTotpSecrets } from './totp.js';

/** What `resealAtStartup` did and found. Counts only. */
export type ResealResult = {
  /** Secrets that the previous key had sealed and that are now sealed with the current key. */
  readonly resealed: number;
  /** Secrets that neither the current nor the previous key opens: they stay as they are. */
  readonly unopenable: number;
};

/**
 * The start-up step for the secret key (SIMPLIFY-1a), in the caller's transaction.
 * It takes the `installation` row `FOR UPDATE` first, the lock start-up already
 * serialises on, because what it does depends on what the database holds (CLAUDE.md,
 * Data rules): servers that start together take turns, and the second finds the
 * first one's work done. Then, in one step:
 *
 * - **Re-seal.** Every authenticator secret that opens with the previous key is
 *   sealed again with the current key, so that after one start the previous key can
 *   be removed from the configuration. One `auth.totp-secrets-resealed` event holds
 *   the count, and is written only when it is above 0.
 * - **Count.** Secrets that open with neither key, including a value that is not in
 *   the sealed form. They are left exactly as they are and counted, so the caller
 *   can warn once. Nothing here refuses to start: the people they belong to sign in
 *   another way and set their authenticator app up again.
 *
 * Only server start-up calls this, before any request is served, so it checks no
 * permission. No secret, key, key id or person is returned or audited.
 *
 * @throws AuthStateError `installation-missing` when there is no installation row.
 * @throws RecordWriteError when the database refuses a write; it carries the
 * SQLSTATE and constraint name only.
 */
export async function resealAtStartup(
  tx: Tx,
  input: { dataKeys: DataKeyRing; now: Date },
): Promise<ResealResult> {
  const { dataKeys, now } = input;
  const installationId = await guardedAuth('installation', 'lock', async () => {
    const [row] = await tx
      .select({ id: installation.id })
      .from(installation)
      .limit(1)
      .for('update');
    if (row === undefined) throw new AuthStateError('installation-missing');
    return row.id;
  });
  const { resealed, unopenable } = await resealTotpSecrets(tx, {
    dataKeys,
    now,
  });
  if (resealed > 0) {
    await guardedAuth('audit_event', 'insert', () =>
      recordAuthAudit(tx, {
        category: AUTH_AUDIT.totpSecretsResealed,
        action: 'reseal',
        actor: { type: 'system', id: null },
        targetType: 'installation',
        targetId: installationId,
        details: { count: resealed },
        occurredAt: now,
      }),
    );
  }
  return { resealed, unopenable };
}
