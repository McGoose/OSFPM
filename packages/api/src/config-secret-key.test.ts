import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { inspect } from 'node:util';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DataKeyRing } from '@osfpm/core/src/keys/data-keys.js';
import {
  TEST_SECRET_KEY,
  TEST_SECRET_KEY_BASE64,
  testSecretKey,
} from '@osfpm/core/src/keys/test-support.js';
import { ConfigError, loadConfig } from './config.js';

/**
 * The secret key in the configuration (SIMPLIFY-1a): `OSFPM_SECRET_KEY` or
 * `OSFPM_SECRET_KEY_FILE`, optionally a previous one, read once, never echoed, and
 * deleted from the environment it came from. Every key here is invented.
 */

const AAD = 'totp_credential:018f0000-0000-7000-8000-000000000001';
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

/** The settings that are not about the key, valid. */
const REST = {
  DATABASE_URL: 'postgres://osfpm:hunter2-not-real@db.internal/osfpm',
  OSFPM_PUBLIC_URL: 'https://osfpm.example.test',
};

/** The four variables that hold or name the key. */
const KEY_VARIABLES = [
  'OSFPM_SECRET_KEY',
  'OSFPM_SECRET_KEY_FILE',
  'OSFPM_SECRET_KEY_PREVIOUS',
  'OSFPM_SECRET_KEY_PREVIOUS_FILE',
];

const base64 = (label: string) => testSecretKey(label).toString('base64');

/** A reader that serves `files` by path and fails for any other, as a missing file does. */
function reader(files: Record<string, string>) {
  return (path: string): string => {
    if (!Object.hasOwn(files, path)) {
      throw Object.assign(new Error(`ENOENT: no such file, open '${path}'`), {
        code: 'ENOENT',
      });
    }
    return files[path]!;
  };
}

/** The message of the `ConfigError` for `env`, and that the error is one. */
function refusal(
  env: Record<string, string | undefined>,
  readFile?: (path: string) => string,
): string {
  try {
    loadConfig({ ...REST, ...env }, readFile);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).message;
  }
  throw new Error('Expected loadConfig to refuse this environment');
}

describe('loadConfig: the secret key', () => {
  it('reads OSFPM_SECRET_KEY as 32 bytes of base64 into a ring that seals and opens', () => {
    const config = loadConfig({
      ...REST,
      OSFPM_SECRET_KEY: TEST_SECRET_KEY_BASE64,
    });

    const sealed = config.dataKeys.encrypt(SECRET, AAD);
    expect(sealed.split('.')[1]).toBe(config.dataKeys.currentKeyId);
    expect(config.dataKeys.decrypt(sealed, AAD)).toBe(SECRET);
    // The same key opens it in a ring made by hand: the config read the bytes it was given.
    expect(
      new DataKeyRing({ current: TEST_SECRET_KEY }).decrypt(sealed, AAD),
    ).toBe(SECRET);
  });

  it('is required: neither form is a ConfigError that names both variables and how to make a key', () => {
    const message = refusal({});

    expect(message).toContain('OSFPM_SECRET_KEY');
    expect(message).toContain('OSFPM_SECRET_KEY_FILE');
    expect(message).toContain('openssl rand -base64 32');
    // An empty variable counts as not set.
    expect(refusal({ OSFPM_SECRET_KEY: '', OSFPM_SECRET_KEY_FILE: '' })).toBe(
      message,
    );
  });

  it('refuses both forms at once, without echoing either', () => {
    const message = refusal({
      OSFPM_SECRET_KEY: TEST_SECRET_KEY_BASE64,
      OSFPM_SECRET_KEY_FILE: '/run/secrets/the-path-marker',
    });

    expect(message).toContain('OSFPM_SECRET_KEY and OSFPM_SECRET_KEY_FILE');
    expect(message).toContain('exactly one');
    expect(message).not.toContain(TEST_SECRET_KEY_BASE64);
    expect(message).not.toContain('the-path-marker');
  });

  it.each([
    ['31 bytes', randomBytes(31).toString('base64')],
    ['33 bytes', randomBytes(33).toString('base64')],
    ['16 bytes', randomBytes(16).toString('base64')],
    ['64 bytes', randomBytes(64).toString('base64')],
    ['one byte', Buffer.from([1]).toString('base64')],
  ])('refuses a key of %s', (_name, value) => {
    const message = refusal({ OSFPM_SECRET_KEY: value });

    expect(message).toContain('OSFPM_SECRET_KEY');
    expect(message).toContain('32 random bytes in base64');
    expect(message).not.toContain(value);
  });

  it.each([
    [
      'text that is not base64',
      'this is *not* base64 at all, it is a sentence',
    ],
    ['base64url, not base64', TEST_SECRET_KEY.toString('base64url') + '-_'],
    [
      'base64 with the padding cut off',
      TEST_SECRET_KEY_BASE64.replace(/=+$/, ''),
    ],
    ['hex', TEST_SECRET_KEY.toString('hex')],
    [
      'a key with a space inside it',
      `${base64('x').slice(0, 20)} ${base64('x').slice(20)}`,
    ],
    ['a key with a character added', `${TEST_SECRET_KEY_BASE64}!`],
    ['a very long text', 'A'.repeat(100_000)],
  ])('refuses %s, and says nothing of its content', (_name, value) => {
    const message = refusal({ OSFPM_SECRET_KEY: value });

    expect(message).toContain('OSFPM_SECRET_KEY');
    expect(message).not.toContain(value);
    expect(message).not.toContain('sentence');
  });

  it('refuses 32 characters of base64, which are 24 bytes, taken for a 32-byte key', () => {
    expect(() =>
      loadConfig({ ...REST, OSFPM_SECRET_KEY: 'a'.repeat(32) }),
    ).toThrow(ConfigError);
  });
});

describe('loadConfig: OSFPM_SECRET_KEY_FILE', () => {
  it('reads the key from a file, and ignores a final newline and trailing whitespace, as a Docker secret has', () => {
    for (const ending of ['', '\n', '\r\n', '\n\n', '  \t\n']) {
      const config = loadConfig(
        { ...REST, OSFPM_SECRET_KEY_FILE: '/run/secrets/osfpm_secret_key' },
        reader({
          '/run/secrets/osfpm_secret_key': TEST_SECRET_KEY_BASE64 + ending,
        }),
      );

      expect(config.dataKeys.currentKeyId).toBe(
        new DataKeyRing({ current: TEST_SECRET_KEY }).currentKeyId,
      );
    }
  });

  it('reads a real file with the default reader', () => {
    const folder = mkdtempSync(join(tmpdir(), 'osfpm-secret-key-'));
    try {
      const path = join(folder, 'osfpm_secret_key');
      writeFileSync(path, `${TEST_SECRET_KEY_BASE64}\n`);

      const config = loadConfig({ ...REST, OSFPM_SECRET_KEY_FILE: path });

      const sealed = config.dataKeys.encrypt(SECRET, AAD);
      expect(
        new DataKeyRing({ current: TEST_SECRET_KEY }).decrypt(sealed, AAD),
      ).toBe(SECRET);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('refuses a file that cannot be read, and does not repeat the path or the system message', () => {
    const message = refusal(
      { OSFPM_SECRET_KEY_FILE: '/run/secrets/the-path-marker' },
      reader({}),
    );

    expect(message).toContain('OSFPM_SECRET_KEY_FILE');
    expect(message).toContain('could not be read');
    expect(message).not.toContain('the-path-marker');
    expect(message).not.toContain('ENOENT');
  });

  it('refuses a file that is not a key, and repeats nothing from it', () => {
    for (const content of [
      '',
      '\n',
      'a note somebody left in the file, with a marker-7731',
      base64('short').slice(0, 30),
      randomBytes(31).toString('base64'),
    ]) {
      const message = refusal(
        { OSFPM_SECRET_KEY_FILE: '/run/secrets/k' },
        reader({ '/run/secrets/k': content }),
      );

      expect(message).toContain('OSFPM_SECRET_KEY_FILE');
      expect(message).toContain('32 random bytes in base64');
      if (content.trim() !== '') expect(message).not.toContain(content.trim());
      expect(message).not.toContain('marker-7731');
    }
  });

  it('does not print a key that was put in the FILE variable by mistake', () => {
    const message = refusal({ OSFPM_SECRET_KEY_FILE: TEST_SECRET_KEY_BASE64 });

    expect(message).toContain('OSFPM_SECRET_KEY_FILE');
    expect(message).not.toContain(TEST_SECRET_KEY_BASE64);
  });

  it('does not read the file at all when the key is given directly', () => {
    const read = () => {
      throw new Error('must not be called');
    };

    expect(() =>
      loadConfig({ ...REST, OSFPM_SECRET_KEY: TEST_SECRET_KEY_BASE64 }, read),
    ).not.toThrow();
  });
});

describe('loadConfig: the previous key, for a rotation', () => {
  it('is optional, and a ring with it opens what the previous key sealed and seals with the current one', () => {
    const before = new DataKeyRing({ current: testSecretKey('A') });
    const sealedByA = before.encrypt(SECRET, AAD);

    const config = loadConfig({
      ...REST,
      OSFPM_SECRET_KEY: base64('B'),
      OSFPM_SECRET_KEY_PREVIOUS: base64('A'),
    });

    expect(config.dataKeys.decrypt(sealedByA, AAD)).toBe(SECRET);
    expect(config.dataKeys.currentKeyId).toBe(
      new DataKeyRing({ current: testSecretKey('B') }).currentKeyId,
    );
    expect(config.dataKeys.encrypt(SECRET, AAD).split('.')[1]).toBe(
      config.dataKeys.currentKeyId,
    );
    expect(config.dataKeys.isSealedWithCurrentKey(sealedByA)).toBe(false);
  });

  it('can be read from a file too, while the current key is a value', () => {
    const config = loadConfig(
      {
        ...REST,
        OSFPM_SECRET_KEY: base64('B'),
        OSFPM_SECRET_KEY_PREVIOUS_FILE: '/run/secrets/previous',
      },
      reader({ '/run/secrets/previous': `${base64('A')}\n` }),
    );
    const sealedByA = new DataKeyRing({ current: testSecretKey('A') }).encrypt(
      SECRET,
      AAD,
    );

    expect(config.dataKeys.decrypt(sealedByA, AAD)).toBe(SECRET);
  });

  it('refuses both previous forms at once, at most one being allowed', () => {
    const message = refusal({
      OSFPM_SECRET_KEY: base64('B'),
      OSFPM_SECRET_KEY_PREVIOUS: base64('A'),
      OSFPM_SECRET_KEY_PREVIOUS_FILE: '/run/secrets/previous',
    });

    expect(message).toContain(
      'OSFPM_SECRET_KEY_PREVIOUS and OSFPM_SECRET_KEY_PREVIOUS_FILE',
    );
    expect(message).toContain('at most one');
    expect(message).not.toContain(base64('A'));
  });

  it('refuses a previous key that is the current key, in either form, without echoing it', () => {
    const same = refusal({
      OSFPM_SECRET_KEY: base64('B'),
      OSFPM_SECRET_KEY_PREVIOUS: base64('B'),
    });
    const sameFromFile = refusal(
      {
        OSFPM_SECRET_KEY_FILE: '/run/secrets/current',
        OSFPM_SECRET_KEY_PREVIOUS: base64('B'),
      },
      reader({ '/run/secrets/current': `${base64('B')}\n` }),
    );

    for (const message of [same, sameFromFile]) {
      expect(message).toContain('OSFPM_SECRET_KEY_PREVIOUS');
      expect(message).toContain('must differ from the current key');
      expect(message).not.toContain(base64('B'));
    }
  });

  it('refuses a previous key that is not 32 bytes of base64, naming its own variable', () => {
    const value = randomBytes(31).toString('base64');
    const message = refusal({
      OSFPM_SECRET_KEY: base64('B'),
      OSFPM_SECRET_KEY_PREVIOUS: value,
    });

    expect(message).toContain('OSFPM_SECRET_KEY_PREVIOUS');
    expect(message).not.toContain(value);
  });

  it('refuses a previous key file that cannot be read, naming its own variable', () => {
    const message = refusal(
      {
        OSFPM_SECRET_KEY: base64('B'),
        OSFPM_SECRET_KEY_PREVIOUS_FILE: '/run/secrets/previous',
      },
      reader({}),
    );

    expect(message).toContain('OSFPM_SECRET_KEY_PREVIOUS_FILE');
    expect(message).not.toContain('/run/secrets/previous');
  });
});

describe('loadConfig: the secret key variables are deleted from the environment', () => {
  it('removes all four from the object it was given when the configuration is valid, and keeps the others', () => {
    const env: Record<string, string | undefined> = {
      ...REST,
      OSFPM_SECRET_KEY: base64('B'),
      OSFPM_SECRET_KEY_PREVIOUS: base64('A'),
      OSFPM_SECRET_KEY_FILE: undefined,
      PORT: '8080',
    };

    const config = loadConfig(env);

    expect(config.port).toBe(8080);
    for (const name of KEY_VARIABLES) {
      expect(Object.hasOwn(env, name), name).toBe(false);
    }
    expect(JSON.stringify(env)).not.toContain(base64('B'));
    expect(JSON.stringify(env)).not.toContain(base64('A'));
    // Nothing else was touched.
    expect(env.DATABASE_URL).toBe(REST.DATABASE_URL);
    expect(env.PORT).toBe('8080');
  });

  it('removes the file forms too, and does so even when the configuration is refused', () => {
    const env: Record<string, string | undefined> = {
      DATABASE_URL: REST.DATABASE_URL,
      OSFPM_SECRET_KEY_FILE: '/run/secrets/k',
      OSFPM_SECRET_KEY_PREVIOUS_FILE: '/run/secrets/p',
    };

    expect(() => loadConfig(env, reader({}))).toThrow(ConfigError);

    for (const name of KEY_VARIABLES) {
      expect(Object.hasOwn(env, name), name).toBe(false);
    }
    // The other settings are as they were, so a caller can still print what it was given.
    expect(env.DATABASE_URL).toBe(REST.DATABASE_URL);
  });

  it('removes them from process.env, which a child process would inherit', () => {
    const saved = { ...process.env };
    try {
      process.env.DATABASE_URL = REST.DATABASE_URL;
      process.env.OSFPM_PUBLIC_URL = REST.OSFPM_PUBLIC_URL;
      process.env.OSFPM_SECRET_KEY = TEST_SECRET_KEY_BASE64;
      process.env.OSFPM_SECRET_KEY_PREVIOUS = base64('A');

      loadConfig();

      expect(process.env.OSFPM_SECRET_KEY).toBeUndefined();
      expect(process.env.OSFPM_SECRET_KEY_PREVIOUS).toBeUndefined();
      expect(JSON.stringify(process.env)).not.toContain(TEST_SECRET_KEY_BASE64);
    } finally {
      for (const name of Object.keys(process.env)) delete process.env[name];
      Object.assign(process.env, saved);
    }
  });
});

describe('loadConfig: the configuration holds no key in the open', () => {
  it('shows no key when it is turned into JSON or printed', () => {
    const config = loadConfig({
      ...REST,
      OSFPM_SECRET_KEY: base64('B'),
      OSFPM_SECRET_KEY_PREVIOUS: base64('A'),
    });
    const text = `${JSON.stringify(config)} ${inspect(config.dataKeys, { depth: 5 })}`;

    for (const label of ['A', 'B']) {
      expect(text).not.toContain(base64(label));
      expect(text).not.toContain(testSecretKey(label).toString('hex'));
    }
  });
});
