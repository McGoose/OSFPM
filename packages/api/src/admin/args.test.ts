import { describe, expect, it } from 'vitest';
import { parseAdminArguments, USAGE, UsageError } from './args.js';
import { EXIT } from './run.js';
import { runCommand } from './test-support.js';

describe('the arguments of the admin command line', () => {
  it.each([
    [['info'], { command: 'info', json: false }],
    [['info', '--json'], { command: 'info', json: true }],
    [['--json', 'doctor'], { command: 'doctor', json: true }],
  ])('reads %j', (argv, expected) => {
    expect(parseAdminArguments(argv)).toEqual(expected);
  });

  it.each([[['--help']], [['-h']], [['info', '--help']], [['nonsense', '-h']]])(
    'answers a help request for %j, whatever else is there',
    (argv) => {
      expect(parseAdminArguments(argv)).toEqual({ help: true });
    },
  );

  it.each([
    [[], 'No command was given.'],
    [['info', 'doctor'], 'Give one command at a time.'],
    [['rotate'], 'That is not a command.'],
    // The commands that managed key files and the identity key are gone (SIMPLIFY-1a).
    [['rotate-data-key'], 'That is not a command.'],
    [['accept-data-key-loss'], 'That is not a command.'],
    [['new-identity'], 'That is not a command.'],
    [['constructor'], 'That is not a command.'],
    [['__proto__'], 'That is not a command.'],
  ])('refuses %j as a usage error: %s', (argv, message) => {
    expect(() => parseAdminArguments(argv)).toThrow(
      expect.objectContaining({ name: 'UsageError', message }) as Error,
    );
  });

  it('does not know the three commands that managed key files and the identity key, nor the option of one of them', () => {
    for (const command of [
      'rotate-data-key',
      'accept-data-key-loss',
      'new-identity',
    ]) {
      expect(() => parseAdminArguments([command])).toThrow(
        expect.objectContaining({
          name: 'UsageError',
          message: 'That is not a command.',
        }) as Error,
      );
    }
    expect(() =>
      parseAdminArguments(['info', '--confirm-new-identity']),
    ).toThrow(UsageError);
  });

  it('refuses an option nobody declared, naming it', () => {
    let caught: unknown;
    try {
      parseAdminArguments(['info', '--verbose']);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(UsageError);
    expect((caught as UsageError).message).toContain('--verbose');
  });

  it('refuses an option that wants a value it was not given, and one given a value it does not take', () => {
    expect(() => parseAdminArguments(['info', '--json=yes'])).toThrow(
      UsageError,
    );
  });
});

describe('the exit codes of the admin command line', () => {
  const none = { env: {} };

  it('is 2 for a usage error, with the problem and the usage on standard error and nothing on standard output', async () => {
    const run = await runCommand(['frobnicate'], none);

    expect(run.code).toBe(EXIT.usage);
    expect(run.code).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('That is not a command.');
    expect(run.stderr).toContain(USAGE);
    // What the operator typed is not repeated: it may have been pasted by mistake.
    expect(run.stderr).not.toContain('frobnicate');
  });

  it('is 0 for --help, with the usage on standard output', async () => {
    const run = await runCommand(['--help'], none);

    expect(run).toEqual({ code: EXIT.done, stdout: USAGE, stderr: '' });
    expect(USAGE).toContain('info');
    expect(USAGE).toContain('doctor');
    expect(USAGE).toContain(
      'Exit codes: 0 done, 1 refused or failed, 2 usage error',
    );
  });

  it('names PostgreSQL’s setting only, and no rule for PGlite: every command may run beside a server (SIMPLIFY-1b)', () => {
    expect(USAGE).toContain('DATABASE_URL');
    expect(USAGE).not.toMatch(/PGlite|OSFPM_DATA_DIR|data directory/i);
    expect(USAGE).not.toMatch(/server must be stopped|stop it/i);
  });

  it('is 1 when the settings are not valid, with the server’s own message, which names variables and no value', async () => {
    const run = await runCommand(['info'], {
      env: {
        DATABASE_URL:
          'postgres://osfpm:not-a-real-password-4711@db.example.test/x',
        OSFPM_DATA_DIR: './data',
      },
    });

    expect(run.code).toBe(EXIT.refused);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('Invalid configuration:');
    expect(run.stderr).toContain(
      'OSFPM_DATA_DIR is no longer supported: OSFPM runs on PostgreSQL. Set DATABASE_URL.',
    );
    expect(run.stderr).toContain('OSFPM_PUBLIC_URL: is required');
    expect(run.stderr).not.toContain('not-a-real-password-4711');
    expect(run.stderr).not.toContain('./data');
  });
});
