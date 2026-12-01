import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testTargets } from '@osfpm/core/src/db/test-support.js';
import { createTestApp } from './test-support.js';

/** The server's timeouts (SEC-01a, HTTP-1). The database plays no part, so one target is enough. */
describe('the timeouts of the server', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp(testTargets[0]!);
    await ctx.app.ready();
  });
  afterAll(async () => {
    await ctx.close();
  });

  it('gives a client 30 seconds to send a whole request, and drops a silent connection after 60', () => {
    // Fastify's type of `initialConfig` leaves `requestTimeout` out; the value is there.
    const config = ctx.app.initialConfig as {
      readonly requestTimeout?: number;
      readonly connectionTimeout?: number;
    };
    expect(config.requestTimeout).toBe(30_000);
    expect(config.connectionTimeout).toBe(60_000);
    expect(ctx.app.server.requestTimeout).toBe(30_000);
    expect(ctx.app.server.timeout).toBe(60_000);
  });

  // Node swaps the two limits when the headers get more than the whole request,
  // which with its default of 60 seconds would give a slow body 60, not 30.
  it('gives the headers no longer than the whole request, so the request limit holds', () => {
    expect(ctx.app.server.headersTimeout).toBe(30_000);
  });
});
