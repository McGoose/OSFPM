import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSession, revokeSession } from '@osfpm/core/src/auth/sessions.js';
import {
  seedActiveUser,
  seedMembership,
  seedPasskey,
  seedPassword,
  seedResetScene,
  seedTotp,
  softwareAuthenticator,
  totpCodeAt,
  type ResetScene,
} from '@osfpm/core/src/auth/test-support.js';
import { migrate } from '@osfpm/core/src/db/migrate.js';
import {
  accessReset,
  invite,
  loginChallenge,
  passkeyCredential,
  passwordCredential,
  recoveryCode,
  totpCredential,
} from '@osfpm/core/src/db/schema/index.js';
import {
  testTargets,
  type TestTarget,
} from '@osfpm/core/src/db/test-support.js';
import { API_PREFIX } from '../api-version.js';
import {
  createTestApp,
  TEST_PUBLIC_ORIGIN,
  TEST_SERVER_KEYS,
} from '../test-support.js';
import { SESSION_COOKIE } from './cookie.js';

/**
 * Every route that changes how a person signs in, or makes a new way in (an invite, a
 * reset link), passes the session it came in on to the service, which reads it again
 * under the person's row (SEC-01a, SIGNIN-1 and LINKS-1). The session is ended here
 * after the request has been let in and its body read, as a password change or an
 * admin reset might end it while a slow body arrives, and the route must then answer
 * 401 and change nothing. This walks every route the app registers under `/auth`,
 * and every one that makes an invite or a reset link, so a new one has to be put in
 * one of the two lists.
 */

const PASSWORD = 'harbour-warehouse-night-shoot';
const NEW_PASSWORD = 'lantern-crane-quiet-morning';

type Request = {
  readonly method: 'PUT' | 'POST' | 'PATCH' | 'DELETE';
  readonly url: string;
  readonly payload?: Record<string, unknown>;
};

/** A route that changes how a person signs in, and a request for it that goes through. */
type CredentialRoute = {
  readonly method: Request['method'];
  /** The route's pattern, as the app registers it. */
  readonly url: string;
  /** The status of the request when its session is live. */
  readonly status: number;
  /** Sets the person up and answers the request; `send` is for a first request it needs. */
  readonly arrange: (
    userId: string,
    send: (request: Request) => Promise<{ body: Record<string, unknown> }>,
  ) => Promise<Request>;
};

const authUrl = (path: string) => `${API_PREFIX}/auth${path}`;

/** The address of an organisation's routes. */
const organisationsUrl = (path: string) => `${API_PREFIX}/organisations${path}`;

/** The routes that make a new way in: they hand out a link. */
const LINK_ROUTES = [
  organisationsUrl('/:organisationId/invites'),
  organisationsUrl('/:organisationId/members/:userId/reset-link'),
];

/** The routes under `/auth` that change nothing about how a person signs in. */
const CHANGES_NO_CREDENTIAL = [
  // Signing out, and ending a session of one's own: they only take access away.
  `POST ${authUrl('/logout')}`,
  `DELETE ${authUrl('/sessions/:id')}`,
];

describe.each(testTargets)(
  'a session ended while its request is on the way, on $name',
  (target: TestTarget) => {
    let ctx: Awaited<ReturnType<typeof createTestApp>>;
    let scene: ResetScene;
    const walked: string[] = [];
    /** When set, the session of the next request is revoked just before its handler runs. */
    let endSession = false;
    let addresses = 0;

    beforeAll(async () => {
      ctx = await createTestApp(target);
      await migrate(ctx.database);
      // The installation, an organisation and its Administrator role.
      scene = await seedResetScene(ctx.database, new Date());
      // Added before the app is ready, so every plugin the app registers inherits them.
      ctx.app.addHook('onRoute', (route) => {
        const methods = Array.isArray(route.method)
          ? route.method
          : [route.method];
        for (const method of methods) {
          const underAuth =
            route.url.startsWith(`${API_PREFIX}/auth/`) &&
            route.config?.auth !== 'none' &&
            !['GET', 'HEAD', 'OPTIONS'].includes(method);
          const makesLink =
            method === 'POST' &&
            (route.url.endsWith('/invites') ||
              route.url.endsWith('/reset-link'));
          if (underAuth || makesLink) {
            walked.push(`${method} ${route.url}`);
          }
        }
      });
      ctx.app.addHook('preHandler', async (request) => {
        if (!endSession || request.auth === null) return;
        endSession = false;
        await revokeSession(ctx.database.db, request.auth.session.id, {
          reason: 'admin-action',
          now: new Date(),
        });
      });
      await ctx.app.ready();
    });
    afterAll(async () => {
      await ctx.close();
    });

    const db = () => ctx.database.db;

    const inject = (token: string, request: Request) =>
      ctx.app.inject({
        method: request.method,
        url: request.url,
        headers: {
          cookie: `${SESSION_COOKIE}=${token}`,
          origin: TEST_PUBLIC_ORIGIN,
        },
        remoteAddress: `10.14.${Math.floor(addresses / 250)}.${(addresses++ % 250) + 1}`,
        ...(request.payload === undefined ? {} : { payload: request.payload }),
      });

    /** Everything the person signs in with, in a fixed order, so a change shows. */
    async function credentialsOf(userId: string) {
      const of = <Row extends { userId: string | null; id: string }>(
        rows: Row[],
      ) =>
        rows
          .filter((row) => row.userId === userId)
          .sort((a, b) => a.id.localeCompare(b.id));
      return {
        password: of(await db().select().from(passwordCredential)),
        totp: of(await db().select().from(totpCredential)),
        codes: of(await db().select().from(recoveryCode)),
        passkeys: of(await db().select().from(passkeyCredential)),
        challenges: of(await db().select().from(loginChallenge)),
        // The links they made, which are ways in for others.
        invites: (
          await db()
            .select({ id: invite.id, by: invite.createdBy })
            .from(invite)
        ).filter((row) => row.by === userId),
        resets: (
          await db()
            .select({ id: accessReset.id, by: accessReset.createdBy })
            .from(accessReset)
        ).filter((row) => row.by === userId),
      };
    }

    /** Makes `userId` an administrator of the organisation, who may invite and reset. */
    const asAdministrator = (userId: string) =>
      seedMembership(ctx.database, scene.organisationId, userId, 'admin', [
        scene.roles.administrator,
      ]);

    const routes: readonly CredentialRoute[] = [
      {
        method: 'PUT',
        url: authUrl('/password'),
        status: 204,
        arrange: async (userId) => {
          await seedPassword(ctx.database, userId, PASSWORD);
          return {
            method: 'PUT',
            url: authUrl('/password'),
            payload: {
              currentPassword: PASSWORD,
              newPassword: NEW_PASSWORD,
            },
          };
        },
      },
      {
        method: 'POST',
        url: authUrl('/totp/enrol'),
        status: 200,
        arrange: () =>
          Promise.resolve({ method: 'POST', url: authUrl('/totp/enrol') }),
      },
      {
        method: 'POST',
        url: authUrl('/totp/confirm'),
        status: 204,
        arrange: async (userId) => {
          const secret = await seedTotp(ctx.database, userId, {
            confirmed: false,
            dataKeys: TEST_SERVER_KEYS.dataKeys,
          });
          return {
            method: 'POST',
            url: authUrl('/totp/confirm'),
            payload: { code: totpCodeAt(secret, new Date()) },
          };
        },
      },
      {
        method: 'DELETE',
        url: authUrl('/totp'),
        status: 204,
        arrange: async (userId) => {
          await seedPassword(ctx.database, userId, PASSWORD);
          await seedTotp(ctx.database, userId, {
            dataKeys: TEST_SERVER_KEYS.dataKeys,
          });
          return {
            method: 'DELETE',
            url: authUrl('/totp'),
            payload: { password: PASSWORD },
          };
        },
      },
      {
        method: 'POST',
        url: authUrl('/recovery-codes'),
        status: 200,
        arrange: () =>
          Promise.resolve({ method: 'POST', url: authUrl('/recovery-codes') }),
      },
      {
        method: 'POST',
        url: authUrl('/passkeys/register/options'),
        status: 200,
        arrange: () =>
          Promise.resolve({
            method: 'POST',
            url: authUrl('/passkeys/register/options'),
          }),
      },
      {
        method: 'POST',
        url: authUrl('/passkeys/register/verify'),
        status: 201,
        arrange: async (_userId, send) => {
          const started = await send({
            method: 'POST',
            url: authUrl('/passkeys/register/options'),
          });
          const response = softwareAuthenticator().register(
            started.body.options as Parameters<
              ReturnType<typeof softwareAuthenticator>['register']
            >[0],
          );
          return {
            method: 'POST',
            url: authUrl('/passkeys/register/verify'),
            payload: { challenge: started.body.challenge, response },
          };
        },
      },
      {
        method: 'PATCH',
        url: authUrl('/passkeys/:id'),
        status: 200,
        arrange: async (userId) => {
          const id = await seedPasskey(ctx.database, userId);
          return {
            method: 'PATCH',
            url: authUrl(`/passkeys/${id}`),
            payload: { deviceName: 'Production office laptop' },
          };
        },
      },
      {
        method: 'DELETE',
        url: authUrl('/passkeys/:id'),
        status: 204,
        arrange: async (userId) => {
          // A password, so the passkey is not the person's last way to sign in.
          await seedPassword(ctx.database, userId, PASSWORD);
          const id = await seedPasskey(ctx.database, userId);
          return { method: 'DELETE', url: authUrl(`/passkeys/${id}`) };
        },
      },
      {
        method: 'POST',
        url: LINK_ROUTES[0]!,
        status: 201,
        arrange: async (userId) => {
          await asAdministrator(userId);
          return {
            method: 'POST',
            url: organisationsUrl(`/${scene.organisationId}/invites`),
            payload: { tier: 'member', roleIds: [] },
          };
        },
      },
      {
        method: 'POST',
        url: LINK_ROUTES[1]!,
        status: 201,
        arrange: async (userId) => {
          await asAdministrator(userId);
          const person = await seedActiveUser(ctx.database);
          await seedMembership(
            ctx.database,
            scene.organisationId,
            person,
            'member',
            [],
          );
          return {
            method: 'POST',
            url: organisationsUrl(
              `/${scene.organisationId}/members/${person}/reset-link`,
            ),
            payload: {},
          };
        },
      },
    ];

    /** A new person, signed in with a full session, set up for `route`. */
    async function ready(route: CredentialRoute) {
      const userId = await seedActiveUser(ctx.database);
      const { token } = await createSession(db(), {
        userId,
        method: 'password',
        now: new Date(),
      });
      const request = await route.arrange(userId, async (first) => {
        const response = await inject(token, first);
        return { body: response.json<Record<string, unknown>>() };
      });
      return { userId, token, request };
    }

    it('walks every signed-in route under /auth that changes something, and every one that makes a link, and each is in one list', () => {
      expect([...walked].sort()).toEqual(
        [
          ...routes.map((route) => `${route.method} ${route.url}`),
          ...CHANGES_NO_CREDENTIAL,
        ].sort(),
      );
    });

    it.each(routes.map((route) => [`${route.method} ${route.url}`, route]))(
      '%s goes through while the session is live',
      async (_name, route) => {
        const { token, request } = await ready(route);
        expect((await inject(token, request)).statusCode).toBe(route.status);
      },
    );

    it.each(routes.map((route) => [`${route.method} ${route.url}`, route]))(
      '%s is a 401 and changes nothing when the session ends on the way',
      async (_name, route) => {
        const { userId, token, request } = await ready(route);
        const before = await credentialsOf(userId);

        endSession = true;
        const response = await inject(token, request);

        // The hook ran: the session was live when the request was let in.
        expect(endSession).toBe(false);
        expect(response.statusCode).toBe(401);
        expect(response.json()).toMatchObject({
          code: 'authentication-required',
        });
        expect(await credentialsOf(userId)).toEqual(before);
      },
    );
  },
);
