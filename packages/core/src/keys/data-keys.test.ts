import { createHash, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  DataKeyRing,
  ENCRYPTED_PREFIX,
  isEncryptedValue,
  KEY_ID_LABEL,
  keyIdOf,
} from './data-keys.js';
import { DecryptionError } from './errors.js';

/** A ring of one fresh random key. */
function freshRing(): DataKeyRing {
  return new DataKeyRing({ current: randomBytes(32) });
}

const AAD = 'totp_credential:018f0000-0000-7000-8000-000000000001';
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

describe('DataKeyRing', () => {
  it('seals to v1.<key id>.<nonce>.<ciphertext and tag> and opens it again', () => {
    const ring = freshRing();
    const sealed = ring.encrypt(SECRET, AAD);
    const parts = sealed.split('.');
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe('v1');
    expect(parts[1]).toBe(ring.currentKeyId);
    // A 12-byte nonce, and the ciphertext is the 32 characters plus a 16-byte tag.
    expect(Buffer.from(parts[2]!, 'base64url')).toHaveLength(12);
    expect(Buffer.from(parts[3]!, 'base64url')).toHaveLength(
      Buffer.byteLength(SECRET) + 16,
    );
    expect(ring.decrypt(sealed, AAD)).toBe(SECRET);
  });

  it('is recognised by its prefix, and a base32 secret never has it', () => {
    const ring = freshRing();
    expect(isEncryptedValue(ring.encrypt(SECRET, AAD))).toBe(true);
    expect(ENCRYPTED_PREFIX).toBe('v1.');
    expect(isEncryptedValue(SECRET)).toBe(false);
    expect(isEncryptedValue('')).toBe(false);
  });

  it('does not contain the plaintext, or the secret in any base encoding', () => {
    const sealed = freshRing().encrypt(SECRET, AAD);
    expect(sealed).not.toContain(SECRET);
    expect(sealed).not.toContain(Buffer.from(SECRET).toString('base64url'));
    expect(sealed).not.toContain(Buffer.from(SECRET).toString('hex'));
  });

  it('uses a new random nonce for every encryption', () => {
    const ring = freshRing();
    const first = ring.encrypt(SECRET, AAD);
    const second = ring.encrypt(SECRET, AAD);
    expect(first).not.toBe(second);
    expect(first.split('.')[2]).not.toBe(second.split('.')[2]);
  });

  it('refuses a ciphertext opened with other additional data', () => {
    const ring = freshRing();
    const sealed = ring.encrypt(SECRET, AAD);
    expect(() =>
      ring.decrypt(
        sealed,
        'totp_credential:018f0000-0000-7000-8000-000000000002',
      ),
    ).toThrow(DecryptionError);
  });

  it('refuses a ciphertext that was changed in any part', () => {
    const ring = freshRing();
    const [version, keyId, nonce, body] = ring.encrypt(SECRET, AAD).split('.');
    const flip = (text: string) =>
      (text[0] === 'A' ? 'B' : 'A') + text.slice(1);
    for (const tampered of [
      [version, keyId, flip(nonce!), body],
      [version, keyId, nonce, flip(body!)],
      [version, keyId, nonce, body!.slice(0, -4)],
      ['v2', keyId, nonce, body],
    ]) {
      expect(() => ring.decrypt(tampered.join('.'), AAD)).toThrow(
        DecryptionError,
      );
    }
  });

  it('refuses a ciphertext made with a key the ring does not hold', () => {
    const sealed = freshRing().encrypt(SECRET, AAD);
    expect(() => freshRing().decrypt(sealed, AAD)).toThrow(DecryptionError);
  });

  it('refuses text that is not a ciphertext, with no detail in the error', () => {
    const ring = freshRing();
    for (const text of [
      '',
      SECRET,
      'v1.',
      'v1...',
      'v1.a.b.c.d',
      `v1.${ring.currentKeyId}.${'A'.repeat(16)}.${'A'.repeat(200_000)}`,
      '__proto__.constructor.toString.x',
      // The form of a key id before SIMPLIFY-1a (a UUIDv7): no key has that id any more.
      `v1.018f0000-0000-7000-8000-000000000001.${'A'.repeat(16)}.${'A'.repeat(40)}`,
    ]) {
      const error = (() => {
        try {
          ring.decrypt(text, AAD);
        } catch (caught) {
          return caught;
        }
        return undefined;
      })();
      expect(error).toBeInstanceOf(DecryptionError);
      const message = (error as DecryptionError).message;
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain(ring.currentKeyId);
    }
  });

  it('does not show its keys when it is printed or turned into JSON', () => {
    const key = Buffer.alloc(32, 0x41);
    const ring = new DataKeyRing({
      current: key,
      previous: Buffer.alloc(32, 0x42),
    });
    const text = `${JSON.stringify(ring)} ${inspect(ring, { depth: 5 })}`;
    for (const bytes of [key, Buffer.alloc(32, 0x42)]) {
      expect(text).not.toContain(bytes.toString('base64'));
      expect(text).not.toContain(bytes.toString('hex'));
      expect(Object.values(ring)).not.toContain(bytes);
    }
  });

  it('copies the keys it is given, so a caller that changes its buffer changes nothing', () => {
    const key = randomBytes(32);
    const ring = new DataKeyRing({ current: key });
    const sealed = ring.encrypt(SECRET, AAD);
    key.fill(0);
    expect(ring.decrypt(sealed, AAD)).toBe(SECRET);
  });

  it('refuses a key of the wrong length', () => {
    for (const length of [0, 16, 31, 33, 64]) {
      expect(() => new DataKeyRing({ current: randomBytes(length) })).toThrow();
      expect(
        () =>
          new DataKeyRing({
            current: randomBytes(32),
            previous: randomBytes(length),
          }),
      ).toThrow();
    }
  });

  it('refuses a previous key that is the current key', () => {
    const key = randomBytes(32);
    expect(
      () => new DataKeyRing({ current: key, previous: Buffer.from(key) }),
    ).toThrow();
  });
});

describe('the key id', () => {
  it('is the first 16 hex characters of SHA-256 over the label and the key', () => {
    const key = Buffer.alloc(32, 7);
    const expected = createHash('sha256')
      .update(KEY_ID_LABEL)
      .update(key)
      .digest('hex')
      .slice(0, 16);
    expect(keyIdOf(key)).toBe(expected);
    expect(keyIdOf(key)).toMatch(/^[0-9a-f]{16}$/);
    expect(new DataKeyRing({ current: key }).currentKeyId).toBe(expected);
  });

  it('is the same for the same key and different for another', () => {
    const key = randomBytes(32);
    expect(keyIdOf(key)).toBe(keyIdOf(Buffer.from(key)));
    expect(keyIdOf(key)).not.toBe(keyIdOf(randomBytes(32)));
  });

  it('is not the plain hash of the key, which the label keeps apart', () => {
    const key = randomBytes(32);
    const plain = createHash('sha256').update(key).digest('hex').slice(0, 16);
    expect(keyIdOf(key)).not.toBe(plain);
  });
});

describe('the current and the previous key', () => {
  it('seals with the current key; either key opens what it sealed', () => {
    const keyA = randomBytes(32);
    const keyB = randomBytes(32);
    const before = new DataKeyRing({ current: keyA });
    const after = new DataKeyRing({ current: keyB, previous: keyA });
    const sealedBefore = before.encrypt(SECRET, AAD);
    const sealedAfter = after.encrypt(SECRET, AAD);

    expect(sealedAfter.split('.')[1]).toBe(keyIdOf(keyB));
    expect(after.currentKeyId).toBe(keyIdOf(keyB));
    expect(after.decrypt(sealedBefore, AAD)).toBe(SECRET);
    expect(after.decrypt(sealedAfter, AAD)).toBe(SECRET);
    // The ring that does not hold the new key cannot open its text.
    expect(() => before.decrypt(sealedAfter, AAD)).toThrow(DecryptionError);
  });

  it('does not open what a key outside the ring sealed, however it is placed', () => {
    const keyA = randomBytes(32);
    const keyB = randomBytes(32);
    const keyC = randomBytes(32);
    const sealedByC = new DataKeyRing({ current: keyC }).encrypt(SECRET, AAD);
    expect(() =>
      new DataKeyRing({ current: keyB, previous: keyA }).decrypt(
        sealedByC,
        AAD,
      ),
    ).toThrow(DecryptionError);
  });

  it('says whether a value names the current key, without opening it', () => {
    const keyA = randomBytes(32);
    const keyB = randomBytes(32);
    const old = new DataKeyRing({ current: keyA }).encrypt(SECRET, AAD);
    const ring = new DataKeyRing({ current: keyB, previous: keyA });
    expect(ring.isSealedWithCurrentKey(old)).toBe(false);
    expect(ring.isSealedWithCurrentKey(ring.encrypt(SECRET, AAD))).toBe(true);
    expect(ring.isSealedWithCurrentKey(SECRET)).toBe(false);
  });
});
