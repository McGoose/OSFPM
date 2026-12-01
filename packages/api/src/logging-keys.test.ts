import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { loggerOptions, REDACTED } from './logging.js';

/** A value that must never reach a log line. */
const SECRET = 'key-marker-3c9a';

/** A private key as PEM text, the shape a careless message could carry. */
const PEM = `-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEI${SECRET}\n-----END PRIVATE KEY-----\n`;

/** The real logger options, writing to `lines`, and nothing else around them. */
async function logger(removed: 'redact'[] = []) {
  const lines: string[] = [];
  const options = {
    ...(loggerOptions({
      level: 'info',
      stream: { write: (line) => void lines.push(line) },
    }) as Record<string, unknown>),
  };
  for (const name of removed) delete options[name];
  const app = Fastify({ logger: options as never });
  await app.ready();
  return { app, lines };
}

describe('key material in a log line', () => {
  it('masks a key named like key material or a secret, at any depth, in any case', async () => {
    const { app, lines } = await logger();
    app.log.info(
      {
        privateKey: `${SECRET}-a`,
        nested: {
          deeper: { DataKeys: [`${SECRET}-b`], dataKey: `${SECRET}-c` },
        },
        secret: `${SECRET}-d`,
        identity_key: `${SECRET}-e`,
        keyMaterial: `${SECRET}-f`,
        status: 'kept',
      },
      'a line written by hand',
    );
    await app.close();
    const log = lines.join('');
    expect(log).not.toContain(SECRET);
    expect(log).toContain(REDACTED);
    // What is not secret is still there.
    expect(log).toContain('kept');
  });

  it('masks the secret key by every name it goes by: secretKey, SECRET_KEY, the four variables, at any depth', async () => {
    const { app, lines } = await logger();
    const names = [
      'secretKey',
      'SECRET_KEY',
      'secret_key',
      'previousSecretKey',
      'OSFPM_SECRET_KEY',
      'OSFPM_SECRET_KEY_FILE',
      'OSFPM_SECRET_KEY_PREVIOUS',
      'OSFPM_SECRET_KEY_PREVIOUS_FILE',
    ];
    const flat = Object.fromEntries(
      names.map((name, index) => [name, `${SECRET}-flat${index}`]),
    );
    const nested = Object.fromEntries(
      names.map((name, index) => [name, `${SECRET}-deep${index}`]),
    );
    app.log.info(
      { ...flat, config: { env: nested }, status: 'kept' },
      'by hand',
    );
    app.log.info({ env: nested }, 'an environment, logged by mistake');
    await app.close();
    const log = lines.join('');
    expect(log).not.toContain(SECRET);
    expect(log).toContain(REDACTED);
    expect(log).toContain('kept');
  });

  it('masks a private key as PEM text wherever it sits in a string, whole', async () => {
    const { app, lines } = await logger();
    app.log.info({ field: PEM, other: 'kept' }, `the file said ${PEM}`);
    app.log.info(`plain message with ${PEM} inside`);
    await app.close();
    const log = lines.join('');
    expect(log).not.toContain(SECRET);
    expect(log).not.toContain('PRIVATE KEY');
    expect(log).not.toContain('MC4CAQ');
    expect(log).toContain('kept');
  });

  it('does it in the formatter, so the redact paths are not what the guarantee rests on', async () => {
    const { app, lines } = await logger(['redact']);
    app.log.info({ privateKey: SECRET, text: PEM }, 'by hand');
    await app.close();
    expect(lines.join('')).not.toContain(SECRET);
  });

  it('logs an error that carries a key as its class name only', async () => {
    const { app, lines } = await logger();
    app.log.error(
      { err: Object.assign(new Error(PEM), { privateKey: SECRET }) },
      'the key was refused',
    );
    app.log.error(new Error(`${PEM} and ${SECRET}`));
    await app.close();
    expect(lines.join('')).not.toContain(SECRET);
    expect(lines.join('')).not.toContain('PRIVATE KEY');
  });
});
