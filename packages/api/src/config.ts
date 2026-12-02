import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { z } from 'zod';
import {
  DataKeyRing,
  SECRET_KEY_BYTES,
} from '@osfpm/core/src/keys/data-keys.js';

/** The log levels the server accepts. `silent` turns logging off. */
export const LOG_LEVELS = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
] as const;

/** One of `LOG_LEVELS`. */
export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * The validated server configuration. `database` has the shape the core's
 * `createDatabase` takes, so it can be passed on as it is: PostgreSQL, the only
 * database the server and the admin command line run on (SIMPLIFY-1b).
 */
export type Config = {
  readonly database: { readonly driver: 'postgres'; readonly url: string };
  /**
   * The server's secret key, from `OSFPM_SECRET_KEY` or `OSFPM_SECRET_KEY_FILE`, and
   * the previous one while the operator rotates it (`OSFPM_SECRET_KEY_PREVIOUS` or
   * `..._FILE`): the ring that seals and opens authenticator secrets (spec, section
   * Cryptography and keys; SIMPLIFY-1a). The key bytes are in the ring's private
   * fields, so printing the configuration shows no key.
   */
  readonly dataKeys: DataKeyRing;
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  /**
   * `OSFPM_PUBLIC_URL`, written as a browser writes an origin in an `Origin`
   * header (lower case, a default port left out, no trailing slash). The setting
   * itself may have no path, query or fragment, so this is the whole address. It is
   * the only origin allowed to send a state-changing request that carries a session
   * cookie, or that is to a route that makes a session.
   */
  readonly publicOrigin: string;
  /** Run pending migrations when the server starts (`OSFPM_AUTO_MIGRATE`). */
  readonly autoMigrate: boolean;
  /**
   * The reverse proxies whose `X-Forwarded-For` is believed (`OSFPM_TRUSTED_PROXIES`):
   * IP addresses, CIDR ranges, or the names `loopback`, `linklocal` and
   * `uniquelocal`. Empty, the default, believes no header and takes the address
   * of the connection.
   */
  readonly trustedProxies: readonly string[];
};

/**
 * The environment is not a valid configuration. The message lists each problem
 * by variable name and rule. It never repeats a value: `DATABASE_URL` holds a
 * password, and the secret key is the one thing that must never be printed. The
 * path of a secret key file is not repeated either: a key put in the wrong variable
 * would be printed as one.
 */
export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(
      `Invalid configuration:\n${problems.map((problem) => `- ${problem}`).join('\n')}`,
    );
    this.name = 'ConfigError';
  }
}

/** Only the PostgreSQL URL schemes. A bare string is not guessed to be a database. */
function isPostgresUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'postgres:' || protocol === 'postgresql:';
  } catch {
    return false;
  }
}

/**
 * The hosts that may use plain `http`, for development on one machine. Browsers
 * that treat `http://localhost` as a secure context, as Chrome and Firefox do,
 * accept a `Secure` cookie there. Compared
 * against the parsed host name, never as a prefix of the text:
 * `http://localhost.example.org` and `http://localhost@example.org` are not
 * local.
 */
const LOCAL_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1']);

/**
 * True for `https://…` and for `http://` on `localhost` or `127.0.0.1` with any
 * port. Anything else, including plain `http` on a public host, would send the
 * session cookie in the clear.
 */
function isAllowedPublicUrl(value: string): boolean {
  try {
    const { protocol, hostname } = new URL(value);
    return (
      protocol === 'https:' ||
      (protocol === 'http:' && LOCAL_HOSTS.has(hostname))
    );
  } catch {
    return false;
  }
}

/**
 * True for an address that is an origin and nothing more: after the host and the
 * port there is at most one slash. A path, a query or a fragment makes it false.
 * They are refused, not dropped, because the server is reached at the root of its
 * host (the session cookie is `__Host-`, which needs `Path=/`), so an address with
 * a path is one that cannot work, and keeping only its origin would hide that from
 * whoever set it. A `?` or `#` counts even with nothing after it, which `new URL`
 * would report as no query and no fragment. Text that is not a URL passes: the
 * rule on the scheme and the host says so, and one message is enough.
 */
function isOriginOnly(value: string): boolean {
  try {
    const { pathname } = new URL(value);
    return pathname === '/' && !value.includes('?') && !value.includes('#');
  } catch {
    return true;
  }
}

/** The names `proxy-addr`, which Fastify uses, accepts for a group of addresses. */
const PROXY_RANGE_NAMES: ReadonlySet<string> = new Set([
  'loopback',
  'linklocal',
  'uniquelocal',
]);

/**
 * True for one entry of `OSFPM_TRUSTED_PROXIES`: an IP address, a CIDR range with
 * a prefix from 1 to the length of the address, or one of `PROXY_RANGE_NAMES`.
 * A range of `/0` is refused, because trusting every address lets any caller
 * write its own in the header. A host name is refused: it would have to be
 * looked up, and the answer could change.
 */
function isTrustedProxyEntry(entry: string): boolean {
  if (PROXY_RANGE_NAMES.has(entry)) return true;
  const parts = entry.split('/');
  if (parts.length > 2) return false;
  const [address, prefix] = parts;
  const version = isIP(address ?? '');
  if (version === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  const length = Number(prefix);
  return length >= 1 && length <= (version === 4 ? 32 : 128);
}

/** The entries of `OSFPM_TRUSTED_PROXIES`, trimmed, and the names in lower case. */
function proxyEntries(value: string): string[] {
  return value.split(',').map((entry) => {
    const trimmed = entry.trim();
    return PROXY_RANGE_NAMES.has(trimmed.toLowerCase())
      ? trimmed.toLowerCase()
      : trimmed;
  });
}

const environmentSchema = z.object({
  DATABASE_URL: z
    .string('is required: the connection URL of the PostgreSQL database')
    .refine(isPostgresUrl, 'must be a postgres:// or postgresql:// URL'),
  HOST: z.string().default('127.0.0.1'),
  // Plain digits only: `Number()` would also take '  ' (as 0, a random port),
  // '1e3', ' 80 ' and '0x50'. 0 lets the operating system pick a free port,
  // which tests rely on.
  PORT: z
    .string()
    .refine(
      (value) => /^\d{1,5}$/.test(value) && Number(value) <= 65535,
      'must be a whole number from 0 to 65535',
    )
    .transform(Number)
    .default(3000),
  // Any case, because `LOG_LEVEL=INFO` is what people type. The value is
  // lowercased before it is checked, and a wrong one is not repeated.
  LOG_LEVEL: z
    .string()
    .transform((value) => value.toLowerCase())
    .pipe(z.enum(LOG_LEVELS))
    .default('info'),
  // The text of a wrong value is never repeated: a refine message is fixed.
  OSFPM_PUBLIC_URL: z
    .string(
      'is required: the URL users open, such as https://osfpm.example.org',
    )
    .refine(
      isAllowedPublicUrl,
      'must be an https:// URL, or http://localhost or http://127.0.0.1 with any port',
    )
    .refine(
      isOriginOnly,
      'must have no path, query or fragment: give the address alone, such as https://osfpm.example.org (one slash after it is fine)',
    ),
  // `true` or `false` in any case, like LOG_LEVEL. Other spellings (`1`, `yes`)
  // are refused rather than guessed: a typo must not skip the migrations.
  OSFPM_AUTO_MIGRATE: z
    .string()
    .transform((value) => value.toLowerCase())
    .pipe(z.enum(['true', 'false']))
    .transform((value) => value === 'true')
    .default(true),
  // A list, so a refused entry cannot be named without echoing it: the message
  // is fixed, and has no example in it that a value could be mistaken for.
  OSFPM_TRUSTED_PROXIES: z
    .string()
    .refine(
      (value) => proxyEntries(value).every(isTrustedProxyEntry),
      'must be a comma-separated list of IP addresses, CIDR ranges (never a range of everything), or the names loopback, linklocal and uniquelocal',
    )
    .transform(proxyEntries)
    .default([]),
});

const VARIABLES = Object.keys(environmentSchema.shape);

/**
 * What an operator who still sets the PGlite data directory of earlier versions is
 * told. Fixed text, with no value and no path: the server runs on PostgreSQL only
 * (SIMPLIFY-1b), and starting on an empty database while the data sits in that
 * directory would look like lost data.
 */
const DATA_DIR_REFUSAL =
  'OSFPM_DATA_DIR is no longer supported: OSFPM runs on PostgreSQL. Set DATABASE_URL.';

/**
 * The four variables that hold or name the secret key. `loadConfig` deletes them
 * from the environment it was given once it has read them, so nothing started later
 * (a child process, a logger that dumps the environment) can see the key.
 */
const SECRET_KEY_VARIABLES = [
  'OSFPM_SECRET_KEY',
  'OSFPM_SECRET_KEY_FILE',
  'OSFPM_SECRET_KEY_PREVIOUS',
  'OSFPM_SECRET_KEY_PREVIOUS_FILE',
] as const;

/** A secret key is 32 bytes, so 44 characters of base64; this bounds what is decoded, whatever a file holds. */
const MAX_SECRET_KEY_TEXT = 128;

/**
 * The 32 bytes a base64 text stands for, or `undefined` when it is not exactly
 * that. Canonical standard base64 only: the text must be what the bytes encode to,
 * so text with stray characters, a missing pad or a different alphabet is refused
 * and not quietly read as something else. Trailing whitespace and a final newline
 * are ignored (a Docker secret file ends with one).
 */
function decodeSecretKey(text: string): Buffer | undefined {
  const trimmed = text.trimEnd();
  if (trimmed.length === 0 || trimmed.length > MAX_SECRET_KEY_TEXT) {
    return undefined;
  }
  const bytes = Buffer.from(trimmed, 'base64');
  if (
    bytes.length !== SECRET_KEY_BYTES ||
    bytes.toString('base64') !== trimmed
  ) {
    bytes.fill(0);
    return undefined;
  }
  return bytes;
}

/**
 * One secret key from its pair of variables: the value itself, or the path of a
 * file that holds it. Exactly one form, or none when `required` is false. Every
 * problem is added to `problems` by variable name and rule; no value, no key and
 * no file content is ever in one, and neither is the path.
 */
function readSecretKey(
  env: Readonly<Record<string, string | undefined>>,
  names: { readonly value: string; readonly file: string },
  required: boolean,
  readFile: (path: string) => string,
  problems: string[],
): Buffer | undefined {
  const value = env[names.value];
  const file = env[names.file];
  const hasValue = value !== undefined && value !== '';
  const hasFile = file !== undefined && file !== '';
  if (hasValue && hasFile) {
    problems.push(
      `${names.value} and ${names.file} are both set: set ${required ? 'exactly' : 'at most'} one`,
    );
    return undefined;
  }
  if (!hasValue && !hasFile) {
    if (required) {
      problems.push(
        `Set ${names.value} (32 random bytes in base64, made with openssl rand -base64 32) or ${names.file} (the path of a file that holds it, such as a Docker secret)`,
      );
    }
    return undefined;
  }
  if (hasValue) {
    const key = decodeSecretKey(value);
    if (key === undefined) {
      problems.push(
        `${names.value}: must be 32 random bytes in base64, such as the output of openssl rand -base64 32`,
      );
    }
    return key;
  }
  let text: string;
  try {
    text = readFile(file!);
  } catch {
    // The system's message quotes the path, and the path may be a key in the wrong variable.
    problems.push(`${names.file}: the file it names could not be read`);
    return undefined;
  }
  const key = decodeSecretKey(text);
  if (key === undefined) {
    problems.push(
      `${names.file}: the file must hold 32 random bytes in base64, such as the output of openssl rand -base64 32`,
    );
  }
  return key;
}

/**
 * Reads and validates the configuration from `env` (the process environment
 * by default). `DATABASE_URL`, the PostgreSQL database, must be set, and
 * `OSFPM_DATA_DIR`, the PGlite data directory of earlier versions, must not be: it
 * is refused with one fixed sentence (SIMPLIFY-1b). Exactly one of `OSFPM_SECRET_KEY` (32
 * random bytes in base64) or `OSFPM_SECRET_KEY_FILE` (a file that holds the same,
 * for Docker secrets) must be set too; `OSFPM_SECRET_KEY_PREVIOUS` or
 * `OSFPM_SECRET_KEY_PREVIOUS_FILE` may be, at most one, for a rotation, and must
 * differ from the current key. `OSFPM_PUBLIC_URL` must be set too, and it
 * is an origin: `https://…`, or `http://localhost` or `http://127.0.0.1`, with no
 * path other than one slash, no query and no fragment. An empty variable counts as
 * not set, so an `.env` file may list a variable it leaves blank.
 *
 * The four secret key variables are deleted from `env` before this returns, whether
 * or not the configuration was valid, so nothing started later sees the key. The
 * object it is given is changed: a caller that calls it again needs the variables
 * again, or the settings it keeps from the first call. `readFile` reads a key file
 * as text (synchronously: this runs before the server starts); tests pass their own.
 *
 * @throws ConfigError listing every problem found. The server entry prints it
 * and stops. Values are never part of the message.
 */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): Config {
  try {
    return readConfig(env, readFile);
  } finally {
    for (const name of SECRET_KEY_VARIABLES) delete env[name];
  }
}

/** `loadConfig` without the cleanup. */
function readConfig(
  env: Readonly<Record<string, string | undefined>>,
  readFile: (path: string) => string,
): Config {
  const raw: Record<string, string> = {};
  for (const name of VARIABLES) {
    const value = env[name];
    if (value !== undefined && value !== '') raw[name] = value;
  }

  const problems: string[] = [];
  const parsed = environmentSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      problems.push(`${issue.path.join('.')}: ${issue.message}`);
    }
  }
  // Not a setting any more, so it is read here and not by the schema. Empty counts
  // as not set, as for every variable.
  const dataDir = env.OSFPM_DATA_DIR;
  if (dataDir !== undefined && dataDir !== '') problems.push(DATA_DIR_REFUSAL);
  const current = readSecretKey(
    env,
    { value: 'OSFPM_SECRET_KEY', file: 'OSFPM_SECRET_KEY_FILE' },
    true,
    readFile,
    problems,
  );
  const previous = readSecretKey(
    env,
    {
      value: 'OSFPM_SECRET_KEY_PREVIOUS',
      file: 'OSFPM_SECRET_KEY_PREVIOUS_FILE',
    },
    false,
    readFile,
    problems,
  );
  if (current !== undefined && previous?.equals(current) === true) {
    problems.push(
      'OSFPM_SECRET_KEY_PREVIOUS: must differ from the current key',
    );
  }
  if (!parsed.success || problems.length > 0) {
    // The key bytes are not kept: a failed configuration holds no key.
    current?.fill(0);
    previous?.fill(0);
    throw new ConfigError(problems);
  }

  const values = parsed.data;
  return {
    database: { driver: 'postgres', url: values.DATABASE_URL },
    dataKeys: ringOf(current!, previous),
    host: values.HOST,
    port: values.PORT,
    logLevel: values.LOG_LEVEL,
    // `origin` is the form a browser sends: lower case, default port left out.
    publicOrigin: new URL(values.OSFPM_PUBLIC_URL).origin,
    autoMigrate: values.OSFPM_AUTO_MIGRATE,
    trustedProxies: values.OSFPM_TRUSTED_PROXIES,
  };
}

/** The ring of the two keys, after which the bytes read are overwritten: the ring holds its own copy. */
function ringOf(current: Buffer, previous: Buffer | undefined): DataKeyRing {
  const ring = new DataKeyRing({
    current,
    ...(previous === undefined ? {} : { previous }),
  });
  current.fill(0);
  previous?.fill(0);
  return ring;
}
