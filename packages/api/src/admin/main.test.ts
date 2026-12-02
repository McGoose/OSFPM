import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@osfpm/core/src/db/client.js';
import {
  databaseExists,
  testTargets,
} from '@osfpm/core/src/db/test-support.js';
import { TEST_SECRET_KEY_BASE64 } from '@osfpm/core/src/keys/test-support.js';
import { FAKE_DATABASE_URL } from './test-support.js';

/**
 * The program itself, as `pnpm --filter @osfpm/api admin` starts it: a real
 * process over `tsx`, to show that the entry point finds itself, hands the
 * process's arguments and environment to the command line, keeps the report on
 * standard output and the rest on standard error, and exits with the command's
 * code. The commands' own answers are tested in-process, in their own files.
 */
const API = fileURLToPath(new URL('../..', import.meta.url));

/** Runs the entry point with `args`, with no setting of ours in its environment but `extra`. */
function runProgram(args: string[], extra: Record<string, string> = {}) {
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'src/admin/main.ts', ...args],
    {
      cwd: API,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        PATH: process.env.PATH ?? '',
        // Empty counts as not set, so nothing from the machine running the tests gets in.
        DATABASE_URL: '',
        OSFPM_DATA_DIR: '',
        OSFPM_SECRET_KEY: '',
        OSFPM_SECRET_KEY_FILE: '',
        OSFPM_SECRET_KEY_PREVIOUS: '',
        OSFPM_SECRET_KEY_PREVIOUS_FILE: '',
        OSFPM_PUBLIC_URL: '',
        ...extra,
      },
    },
  );
  return {
    code: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

describe('the admin command line as a program', () => {
  it('prints the usage on standard output and exits 0 for --help', () => {
    const run = runProgram(['--help']);

    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Usage: pnpm --filter @osfpm/api admin');
    expect(run.stdout).toContain('OSFPM_SECRET_KEY');
    // The key commands are gone from the usage text, with the key directory.
    expect(run.stdout).not.toMatch(
      /rotate-data-key|accept-data-key-loss|new-identity|OSFPM_KEYS_DIR/,
    );
    expect(run.stderr).toBe('');
  });

  it('exits 2 for a command it does not know, with the problem on standard error and nothing on standard output', () => {
    const run = runProgram(['frobnicate']);

    expect(run.code).toBe(2);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('That is not a command.');
  });

  it('exits 1 for settings that are not valid, with the server’s own message, and never prints a value', () => {
    const run = runProgram(['info'], {
      DATABASE_URL: FAKE_DATABASE_URL,
      OSFPM_DATA_DIR: './data',
    });

    expect(run.code).toBe(1);
    expect(run.stdout).toBe('');
    expect(run.stderr).toContain('Invalid configuration:');
    expect(run.stderr).toContain(
      'OSFPM_DATA_DIR is no longer supported: OSFPM runs on PostgreSQL. Set DATABASE_URL.',
    );
    expect(run.stderr).toContain('OSFPM_PUBLIC_URL: is required');
    // The secret key is read through the same settings, so it is asked for too.
    expect(run.stderr).toContain('OSFPM_SECRET_KEY');
    expect(run.stderr).not.toContain('not-a-real-password-4711');
    expect(run.stderr).not.toContain('./data');
  });
});

/** The PostgreSQL target, when `DATABASE_URL` names a server. */
const postgres = testTargets.find((target) => target.name === 'postgres');

describe.skipIf(postgres === undefined)(
  'the admin command line as a program, on PostgreSQL',
  () => {
    let database: Database;
    let cleanup: () => Promise<void>;
    beforeEach(async () => {
      // A database of the test server, to ask it which databases it has.
      ({ database, cleanup } = await postgres!.create());
    });
    afterEach(async () => {
      await cleanup();
    });

    it('exits 1 and says why when the database the settings name does not exist, and makes nothing', async () => {
      const name = `osfpm_missing_${randomBytes(6).toString('hex')}`;
      const url = new URL(process.env.DATABASE_URL!);
      url.pathname = `/${name}`;

      const run = runProgram(['doctor', '--json'], {
        DATABASE_URL: url.toString(),
        OSFPM_SECRET_KEY: TEST_SECRET_KEY_BASE64,
        OSFPM_PUBLIC_URL: 'http://localhost:3000',
      });

      expect(run.code).toBe(1);
      const report = JSON.parse(run.stdout) as {
        checks: { id: string; status: string }[];
      };
      expect(
        report.checks.find((check) => check.id === 'database')?.status,
      ).toBe('fail');
      expect(run.stderr).toBe('');
      expect(run.stdout).not.toContain(name);
      expect(await databaseExists(database.db, name)).toBe(false);
    });
  },
);
