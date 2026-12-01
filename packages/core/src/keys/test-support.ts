import { createHash } from 'node:crypto';
import { DataKeyRing } from './data-keys.js';

/**
 * Helpers for tests that seal or open a secret. The keys are fixed and invented:
 * the hash of a label, so a test names the key it wants and gets the same 32 bytes
 * every time. They are never a real key. Only tests import this file.
 */

/** A 32-byte key made from `label`: the same label is always the same key, another label another key. */
export function testSecretKey(label = 'default'): Buffer {
  return createHash('sha256')
    .update(`osfpm test secret key: ${label}`)
    .digest();
}

/** The key every test app holds, as the current key. */
export const TEST_SECRET_KEY = testSecretKey();

/** `TEST_SECRET_KEY` as `OSFPM_SECRET_KEY` writes it: base64. */
export const TEST_SECRET_KEY_BASE64 = TEST_SECRET_KEY.toString('base64');

/**
 * A ring over `keys`: the current key (the test key by default) and, if given, the
 * previous one. A test that needs a ring that cannot open another's values passes
 * `testSecretKey('another label')`.
 */
export function testDataKeys(
  keys: { current?: Uint8Array; previous?: Uint8Array } = {},
): DataKeyRing {
  return new DataKeyRing({
    current: keys.current ?? TEST_SECRET_KEY,
    ...(keys.previous === undefined ? {} : { previous: keys.previous }),
  });
}

/** The ring of every test app: the test key alone, with no previous key. */
export const TEST_DATA_KEYS = testDataKeys();
