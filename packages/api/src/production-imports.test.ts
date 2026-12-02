import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * PGlite is the test database only (SIMPLIFY-1b): nothing the server or the admin
 * command line loads at run time may load `@electric-sql/pglite`, which is a
 * development dependency of the core. The entry modules are imported in a process
 * of their own, over `tsx` as `start` and `admin` run them, with a hook that notes
 * every module that is resolved. Importing them runs nothing: each starts only when
 * it is the program.
 */
const API = fileURLToPath(new URL('..', import.meta.url));

/** Notes every resolved module, and prints the count and the ones of PGlite when the process ends. */
const RECORDER = `data:text/javascript,${encodeURIComponent(`
import { registerHooks } from 'node:module';
const seen = new Set();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    seen.add(result.url);
    return result;
  },
});
process.on('exit', () => {
  const pglite = [...seen].filter((url) => url.includes('/@electric-sql/pglite/'));
  process.stdout.write(JSON.stringify({ resolved: seen.size, pglite }));
});
`)}`;

/** What importing `modules`, from the API package, resolves: how many modules, and which of them are PGlite's. */
function resolvedBy(modules: readonly string[]): {
  resolved: number;
  pglite: string[];
} {
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      RECORDER,
      '--input-type=module',
      '--eval',
      modules
        .map((module) => `await import(${JSON.stringify(module)});`)
        .join('\n'),
    ],
    {
      cwd: API,
      encoding: 'utf8',
      // Under the test's own limit (30 seconds), so a hang shows the child's output.
      timeout: 25_000,
      // Nothing of the machine's settings: importing must not need any.
      env: { PATH: process.env.PATH ?? '' },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as { resolved: number; pglite: string[] };
}

describe('what the production entry points load', () => {
  it('is nothing of PGlite, for the server and the admin command line', () => {
    const found = resolvedBy(['./src/server.ts', './src/admin/main.ts']);

    // The hook saw the whole graph: the app, Fastify, the core, the driver.
    expect(found.resolved).toBeGreaterThan(100);
    expect(found.pglite).toEqual([]);
  });

  it('is seen by the hook when a module does load PGlite, which is what makes the test above prove something', () => {
    const found = resolvedBy([
      './src/server.ts',
      '@osfpm/core/src/db/test-support.js',
    ]);

    expect(found.pglite.length).toBeGreaterThan(0);
  });
});
