import type { OutgoingHttpHeaders } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  seedActiveUserWithEmail,
  seedFirstRun,
  seedPassword,
} from '@osfpm/core/src/auth/test-support.js';
import { migrate } from '@osfpm/core/src/db/migrate.js';
import {
  testTargets,
  type TestTarget,
} from '@osfpm/core/src/db/test-support.js';
import { API_PREFIX } from './api-version.js';
import { SESSION_COOKIE } from './auth/cookie.js';
import { createTestApp, TEST_PUBLIC_ORIGIN } from './test-support.js';

/**
 * Control characters in an address or a name, and the characters that turn text
 * around in a name (SEC-01a, HTTP-7). Built from code points, never typed.
 */

const at = String.fromCodePoint;
const NUL = at(0);
const RLO = at(0x202e);
const LRI = at(0x2066);
const BELL = at(7);
/** Woman, zero-width joiner, rocket: a name may hold an emoji made with a joiner. */
const JOINED_EMOJI = at(0x1f469, 0x200d, 0x1f680);

const PASSWORD = 'harbour-lantern-quiet-river';
const SAM = 'sam.demo@demopictures.example';

describe.each(testTargets)(
  'addresses and names with control characters on $name',
  (target: TestTarget) => {
    let ctx: Awaited<ReturnType<typeof createTestApp>>;
    let code: string;
    let addresses = 0;

    beforeAll(async () => {
      ctx = await createTestApp(target, { setupComplete: false });
      await migrate(ctx.database);
      code = await seedFirstRun(ctx.database);
    });
    afterAll(async () => {
      await ctx.close();
    });

    const post = (path: string, payload: unknown, cookie?: string) =>
      ctx.app.inject({
        method: 'POST',
        url: `${API_PREFIX}${path}`,
        headers: {
          origin: TEST_PUBLIC_ORIGIN,
          ...(cookie === undefined
            ? {}
            : { cookie: `${SESSION_COOKIE}=${cookie}` }),
        },
        remoteAddress: `10.13.0.${(addresses += 1)}`,
        payload: payload as Record<string, unknown>,
      });

    const setup = (organisationName: string, displayName: string) =>
      post('/setup', {
        code,
        organisation: {
          name: organisationName,
          country: 'GB',
          baseCurrency: 'GBP',
        },
        admin: {
          email: 'ada.demo@demopictures.example',
          displayName,
          password: PASSWORD,
        },
      });

    const sessionOf = (headers: OutgoingHttpHeaders) => {
      const value = headers['set-cookie'];
      const line = (Array.isArray(value) ? value : [String(value)]).find(
        (found) => found.startsWith(`${SESSION_COOKIE}=`),
      )!;
      return line.slice(SESSION_COOKIE.length + 1).split(';', 1)[0]!;
    };

    let organisationId: string;
    let adminToken: string;

    it('refuses them in the names of setup with a 400, and takes an emoji made with a joiner', async () => {
      for (const [organisationName, displayName] of [
        [`Demo${RLO}Pictures`, 'Ada Demo'],
        [`Demo${LRI}Pictures`, 'Ada Demo'],
        [`Demo${NUL}Pictures`, 'Ada Demo'],
        ['Demo Pictures', `Ada${RLO}Demo`],
        ['Demo Pictures', `Ada${BELL}Demo`],
      ] as const) {
        const response = await setup(organisationName, displayName);
        expect(
          response.statusCode,
          JSON.stringify([organisationName, displayName]),
        ).toBe(400);
        expect(response.json()).toMatchObject({ code: 'validation-failed' });
      }
      // Nothing was made and the code is unspent, so the same code still works.
      const done = await setup(
        `Demo Pictures ${JOINED_EMOJI}`,
        `Ada ${JOINED_EMOJI}`,
      );
      expect(done.statusCode).toBe(201);
      organisationId = done.json<{ organisation: { id: string } }>()
        .organisation.id;
      adminToken = sessionOf(done.headers);
    });

    it('refuses them in the display name of an invite accept with a 400, and takes an emoji made with a joiner', async () => {
      const made = await post(
        `/organisations/${organisationId}/invites`,
        { tier: 'member', roleIds: [] },
        adminToken,
      );
      expect(made.statusCode).toBe(201);
      const link = made.json<{ link: string }>().link;
      const token = link.slice(link.indexOf('#') + 1);
      const accept = (displayName: string) =>
        post('/invites/accept', {
          token,
          account: { email: SAM, displayName, password: PASSWORD },
        });
      for (const displayName of [
        `Sam${RLO}Demo`,
        `Sam${NUL}Demo`,
        `Sam${BELL}Demo`,
      ]) {
        const response = await accept(displayName);
        expect(response.statusCode, JSON.stringify(displayName)).toBe(400);
        expect(response.json()).toMatchObject({ code: 'validation-failed' });
      }
      const accepted = await accept(`Sam ${JOINED_EMOJI}`);
      expect(accepted.statusCode).toBe(201);
      expect(
        accepted.json<{ user: { displayName: string } }>().user.displayName,
      ).toBe(`Sam ${JOINED_EMOJI}`);
    });

    it('refuses a control character in the address of an invite and of a new account with a 400', async () => {
      const made = await post(
        `/organisations/${organisationId}/invites`,
        {
          tier: 'member',
          roleIds: [],
          email: `kim${BELL}@demopictures.example`,
        },
        adminToken,
      );
      expect(made.statusCode).toBe(400);
      const accepted = await post('/invites/accept', {
        token: 'a-token-nobody-has',
        account: {
          email: `kim${NUL}@demopictures.example`,
          displayName: 'Kim Demo',
        },
      });
      expect(accepted.statusCode).toBe(400);
    });

    it('answers a sign-in with a control character in the address as any other that fails, a 401 and never a 500', async () => {
      const userId = await seedActiveUserWithEmail(
        ctx.database,
        'robin.demo@demopictures.example',
      );
      await seedPassword(ctx.database, userId, PASSWORD);
      const wrong = await post('/auth/login/password', {
        email: 'robin.demo@demopictures.example',
        password: 'quiet-lantern-wrong-answer',
      });
      expect(wrong.statusCode).toBe(401);
      for (const control of [NUL, BELL, at(0x7f), at(0x85)]) {
        for (const [path, body] of [
          [
            '/auth/login/password',
            {
              email: `robin.demo${control}@demopictures.example`,
              password: PASSWORD,
            },
          ],
          [
            '/auth/login/recovery',
            {
              email: `robin.demo${control}@demopictures.example`,
              code: 'AAAA-AAAA-AAAA-AAAA',
            },
          ],
        ] as const) {
          const response = await post(path, body);
          expect(response.statusCode, `${path} ${control.codePointAt(0)}`).toBe(
            401,
          );
          expect(response.json()).toMatchObject({ code: 'sign-in-failed' });
        }
      }
    });
  },
);
