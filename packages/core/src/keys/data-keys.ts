import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import { DecryptionError } from './errors.js';

/**
 * The start of every sealed value. A base32 authenticator secret is made of
 * `A-Z` and `2-7`, so it never starts with this, which tells a sealed value from
 * a plain one.
 */
export const ENCRYPTED_PREFIX = 'v1.';

/** True when `value` is in the sealed form (it starts with `ENCRYPTED_PREFIX`). */
export function isEncryptedValue(value: string): boolean {
  return value.startsWith(ENCRYPTED_PREFIX);
}

/** AES-256 takes a 32-byte key. The secret key is exactly this long. */
export const SECRET_KEY_BYTES = 32;
/** GCM's recommended nonce, 96 bits, fresh for every sealing. */
const NONCE_BYTES = 12;
/** The full 128-bit GCM tag, appended to the ciphertext. */
const TAG_BYTES = 16;
/** A sealed value is far shorter than this; anything longer is refused unread. */
const MAX_SEALED_LENGTH = 4096;

/**
 * The label that goes into the hash a key id is made of. It keeps the id apart
 * from every other use of a hash of the same bytes: someone who sees a key id
 * (it is written in each sealed value) cannot use it as the hash of the key in
 * any other place the key might be hashed, and a later change of what an id is
 * made of changes the label, so old and new ids can never be mistaken for each
 * other. The text is part of the sealed format: changing it changes every key id,
 * and every sealed value stops opening.
 */
export const KEY_ID_LABEL = 'osfpm/secret-key-id/v1';

/** How many hex characters of the hash a key id keeps: 64 bits, enough to tell two keys apart. */
const KEY_ID_LENGTH = 16;

/**
 * The id of a key: the first 16 hex characters of SHA-256 over `KEY_ID_LABEL` and
 * the key's bytes. It is written in the clear in every sealed value so that the
 * right key is found; 64 bits of a hash of a 256-bit random key tell nothing about
 * the key. The id is derived, never stored, so it cannot drift from the key it
 * names. The label has a fixed length, so label and key cannot run into each other.
 */
export function keyIdOf(key: Uint8Array): string {
  return createHash('sha256')
    .update(KEY_ID_LABEL)
    .update(key)
    .digest('hex')
    .slice(0, KEY_ID_LENGTH);
}

/**
 * The server's secret key, for encrypting a secret that has to be read back (an
 * authenticator secret: a code cannot be checked against a hash). It holds the
 * current key, which seals everything new, and, while the operator rotates, the
 * previous key: either opens what it sealed. The keys are held in private fields,
 * so printing the ring or turning it into JSON shows the id of the current key and
 * nothing else.
 *
 * Built once from the configuration (`OSFPM_SECRET_KEY` and `OSFPM_SECRET_KEY_PREVIOUS`,
 * read by the API's `loadConfig`) and passed to the services that need it; nothing
 * reads a global. A value is sealed with AES-256-GCM, from the built-in
 * `node:crypto`, as `v1.<key id>.<nonce>.<ciphertext and tag>` with base64url
 * parts. The additional authenticated data ties the text to its row, so text copied
 * to another row does not open (spec, section Cryptography and keys).
 */
export class DataKeyRing {
  readonly #keys: ReadonlyMap<string, Buffer>;
  /** The id of the key that seals new values (`keyIdOf`). */
  readonly currentKeyId: string;

  /**
   * @param keys.current The key that seals new values: 32 bytes.
   * @param keys.previous The key that sealed values before a rotation: 32 bytes, and
   * not the same key as `current`. It only opens.
   * @throws Error when a key is not 32 bytes or the two keys are the same. A
   * programming error: the API's `loadConfig` checks both before it builds a ring.
   */
  constructor(keys: {
    readonly current: Uint8Array;
    readonly previous?: Uint8Array;
  }) {
    const { current, previous } = keys;
    if (
      current.length !== SECRET_KEY_BYTES ||
      (previous !== undefined && previous.length !== SECRET_KEY_BYTES)
    ) {
      throw new Error('A secret key must be 32 bytes');
    }
    this.currentKeyId = keyIdOf(current);
    const held = new Map<string, Buffer>([
      // Copied, so a caller that keeps its buffer cannot change the ring.
      [this.currentKeyId, Buffer.from(current)],
    ]);
    if (previous !== undefined) {
      const previousId = keyIdOf(previous);
      if (previousId === this.currentKeyId) {
        throw new Error(
          'The previous secret key must differ from the current one',
        );
      }
      held.set(previousId, Buffer.from(previous));
    }
    this.#keys = held;
  }

  /**
   * Seals `plaintext` with the current key. `aad` is the additional
   * authenticated data, such as `totp_credential:<user id>`: it is not stored
   * and not secret, but the same text must be given to open the value.
   */
  encrypt(plaintext: string, aad: string): string {
    const key = this.#keys.get(this.currentKeyId)!;
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, nonce, {
      authTagLength: TAG_BYTES,
    });
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const body = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return [
      'v1',
      this.currentKeyId,
      nonce.toString('base64url'),
      Buffer.concat([body, tag]).toString('base64url'),
    ].join('.');
  }

  /**
   * True when `sealed` names the current key, so it needs no re-sealing. It only
   * reads the key id the text carries and opens nothing, so it says nothing about
   * whether the value opens.
   */
  isSealedWithCurrentKey(sealed: string): boolean {
    return sealed.split('.')[1] === this.currentKeyId;
  }

  /**
   * Opens a value `encrypt` made, with the key its id names, for the same `aad`.
   *
   * @throws DecryptionError for anything that is not a value this ring made for
   * this `aad`: a wrong form, an unknown key id, a changed text, other additional
   * data. The error carries no detail and no part of the value.
   */
  decrypt(sealed: string, aad: string): string {
    const parts = sealed.length > MAX_SEALED_LENGTH ? [] : sealed.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') throw new DecryptionError();
    // A Map, so a key id from a caller can never reach a property of an object.
    const key = this.#keys.get(parts[1]!);
    const nonce = Buffer.from(parts[2]!, 'base64url');
    const body = Buffer.from(parts[3]!, 'base64url');
    if (
      key === undefined ||
      nonce.length !== NONCE_BYTES ||
      body.length < TAG_BYTES
    ) {
      throw new DecryptionError();
    }
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, nonce, {
        authTagLength: TAG_BYTES,
      });
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
      return Buffer.concat([
        decipher.update(body.subarray(0, body.length - TAG_BYTES)),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      // The library's message is dropped: it must not become a second answer.
      throw new DecryptionError();
    }
  }
}
