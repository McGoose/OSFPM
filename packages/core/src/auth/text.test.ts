import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Database } from '../db/client.js';
import { createMigratedDatabase, testTargets } from '../db/test-support.js';
import { findLoginUser } from './login-user.js';
import { seedActiveUserWithEmail } from './test-support.js';
import { hasControlCharacter, isAllowedName } from './text.js';
import { isEmailShaped } from './users.js';

/**
 * Control characters in addresses and names, and the characters that turn text
 * around (SEC-01a, HTTP-7). Built from code points, never typed.
 */

const at = String.fromCodePoint;

/** One of each kind of control character: NUL, a C0 one, tab, newline, DEL, NEL and the last C1 one. */
const CONTROLS = [0x00, 0x01, 0x09, 0x0a, 0x7f, 0x85, 0x9f].map((code) =>
  at(code),
);

/** U+202A to U+202E and U+2066 to U+2069: embeddings, overrides and isolates. */
const BIDI = [
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
].map((code) => at(code));

/** A person at work: woman, zero-width joiner, rocket. */
const JOINED_EMOJI = at(0x1f469, 0x200d, 0x1f680);

describe('hasControlCharacter', () => {
  it('finds every control character, wherever it is', () => {
    for (const control of CONTROLS) {
      for (const value of [control, `a${control}`, `${control}b`]) {
        expect(hasControlCharacter(value), JSON.stringify(value)).toBe(true);
      }
    }
  });

  it('is false for ordinary text, an emoji joiner and the bidi controls, which are not control characters', () => {
    for (const value of ['Ada Demo', 'Zoë', JOINED_EMOJI, ...BIDI]) {
      expect(hasControlCharacter(value), JSON.stringify(value)).toBe(false);
    }
  });
});

describe('isAllowedName', () => {
  it('refuses control characters and the bidi controls', () => {
    for (const character of [...CONTROLS, ...BIDI]) {
      expect(
        isAllowedName(`Demo${character}Pictures`),
        character.codePointAt(0)!.toString(16),
      ).toBe(false);
    }
  });

  it('takes ordinary names, an emoji with a joiner, direction marks and the characters next to the refused ranges', () => {
    for (const value of [
      'Demo Pictures',
      'Zoë O’Brien-Nakamura',
      JOINED_EMOJI,
      // Direction marks are not on the list, and neither are the neighbours of its ranges.
      at(0x200e),
      at(0x200f),
      at(0x2029),
      at(0x202f),
      at(0x2065),
      at(0x206a),
    ]) {
      expect(isAllowedName(value), JSON.stringify(value)).toBe(true);
    }
  });
});

describe('isEmailShaped', () => {
  it('refuses an address with a control character in either part', () => {
    for (const control of CONTROLS) {
      for (const email of [
        `ada${control}@demopictures.example`,
        `ada@demo${control}pictures.example`,
        `${control}@demopictures.example`,
      ]) {
        expect(isEmailShaped(email), JSON.stringify(email)).toBe(false);
      }
    }
    expect(isEmailShaped('ada@demopictures.example')).toBe(true);
  });
});

describe.each(testTargets)('findLoginUser on $name', (target) => {
  let database: Database;
  let cleanup: () => Promise<void>;

  beforeAll(async () => {
    ({ database, cleanup } = await createMigratedDatabase(target));
    await seedActiveUserWithEmail(database, 'ada@demopictures.example');
  });
  afterAll(async () => {
    await cleanup();
  });

  it('answers no such user for an address with a control character, and does not fail', async () => {
    for (const control of CONTROLS) {
      for (const email of [
        `ada${control}@demopictures.example`,
        `ada@demopictures.example${control}x`,
      ]) {
        expect(
          await findLoginUser(database.db, email),
          JSON.stringify(email),
        ).toBeUndefined();
      }
    }
  });

  it('still takes the white space around an address off before it looks', async () => {
    expect(
      await findLoginUser(database.db, ' Ada@demopictures.example\n'),
    ).toMatchObject({ email: 'ada@demopictures.example' });
  });
});
