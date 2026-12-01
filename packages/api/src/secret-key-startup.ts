import {
  resealAtStartup,
  type ResealResult,
} from '@osfpm/core/src/auth/reseal-at-startup.js';
import type { App } from './app.js';

/**
 * The start-up step for the secret key: re-seals the authenticator secrets that the
 * previous key sealed with the current key, and counts those that neither key opens
 * (the core's `resealAtStartup`; read it for the rules and the lock). One
 * transaction, which holds the `installation` row lock from the first read to the
 * commit, so servers that start together take turns. It never refuses to start: a
 * secret that cannot be opened is counted, and the caller warns once.
 *
 * Only server start-up calls this, before any request is served, so it checks no
 * permission. Counts only leave it: no key, key id, secret or person.
 *
 * @throws AuthStateError `installation-missing` before the installation row exists.
 * @throws RecordWriteError when the database refuses a write.
 */
export function resealSecretsAtStartup(app: App): Promise<ResealResult> {
  return app.db.db.transaction((tx) =>
    resealAtStartup(tx, { dataKeys: app.dataKeys, now: new Date() }),
  );
}
