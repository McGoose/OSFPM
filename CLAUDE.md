# CLAUDE.md

Standing rules for all AI-assisted work in this repo. If a prompt conflicts with this file, this file wins.

## What OSFPM is

Self-hosted, API-first film production management: one organisation, many projects.
Every client, including the future web app, uses the same public API.

## Stack

- TypeScript (strict) on Node.js LTS.
- PostgreSQL 16 or later; PGlite in memory for tests only. One Drizzle schema and one migration set.
- Zod is the single source for validation, types and OpenAPI.
- HTTP framework: Fastify 5, in `packages/api`, with `fastify-type-provider-zod` and `@fastify/swagger`. The web UI is not chosen yet: do not add one until a prompt says so.

## Planned layout

Monorepo under `packages/`: `core`, `api`, `worker`, one package per module, `sdk-ts`, `contracts`.

## Data rules

- IDs are UUIDv7; no auto-increment keys.
- Every record carries `organisation_id`, `origin_server`, `owner_org` and a visibility marker; timestamps are UTC.
- Fields are tagged `normal` or `sensitive`. Sensitive fields never appear in logs, emails, webhook payloads, exports, error messages or API error responses unless a sensitive scope explicitly allows it.
- Migrations are forward-only; never edit an applied migration.
- Migrations may contain hand-written SQL (triggers, functions, reordered statements) that drizzle snapshots don't track. Say so in the commit message. Never edit an applied migration.
- Migrations may change metadata of existing rows (retention class, defaults) without audit events; they never change security state (revoke, disable, grant).
- Explicit foreign-key names follow `<table>_<target>_fk`; when a table references itself or the same target twice, use `<table>_<column without _id>_fk`.
- A unique key that includes a nullable column is NULLS NOT DISTINCT unless several NULLs are meant to be allowed; Drizzle can't express it on indexes, so add it by hand in the migration with a comment.
- No legal or financial numbers (rates, caps, thresholds, deadlines) in code: they live in rule packs as data.
- Exception: shipped default values (legal periods, rates) may live in one constant marked `verified: false`, until the rule-pack engine replaces them. Never repeat them elsewhere.
- Money columns are numeric; in TypeScript they are decimal strings, never number. Arithmetic on money happens in the database.
- Money strings are validated with `db/decimal.ts`.
- Modules never read other modules' tables; they use core services and events.
- Tenant records are written only through the write helper in `src/db/write.ts`.
- Tables in `SECURITY_TABLES` are written only by the folder their declaration names: the auth service, unless the table declares another in code with a one-line reason (`access_grant`: the sensitive service). Never through the write helper; their changes are audited, not change-logged. `tableWriters()` in `db/columns.ts` is the one record of who writes each security and service-written table, and `write-helper-scan.test.ts` fails on a write from any other folder.
- A security table has no `organisation_id`, except one that declares `organisationScoped` in code (`invite`, `access_reset`, `api_token` and `access_grant`, and the child of `invite`, `invite_role`): the composite keys that keep an invite and its roles, a reset link and its person's membership, a token and its owner's membership and project, or a grant and its project, person and role, inside one organisation need the column. The write helper still refuses them.
- `user`, `installation`, `user_access_profile` and `user_preferences` are install-level tables, written only by the core service declared for each in `SERVICE_WRITTEN_TABLES` (the auth service for the first two, which also does first-run setup; the sensitive service for the profile; the preferences service for the preferences), never through the write helper; their changes are audited, not change-logged.
- The setup code and the emergency access link are the only secrets OSFPM prints; both go to stderr outside the logger.
- The secret key comes only from `OSFPM_SECRET_KEY` or `OSFPM_SECRET_KEY_FILE` (and their `_PREVIOUS` forms). It is never in the repository, the database, a file the server writes, a log, an error or an event. A secret encrypted at rest carries its key id and is bound to its row with additional authenticated data.
- A start-up step whose action depends on what the database holds runs inside the `installation` row lock.
- An offline-command runs only while no server uses the database (the in-use marker). No command uses this role yet; it is kept for a future restore command. The admin command line prints counts and ids. It never prints a secret, a key id, an address or a database URL; the one exception is the emergency access link, which goes to stderr.
- Admin command messages never repeat what the operator typed. A secret is printed only after the transaction that makes it has committed.
- Test fixtures may insert rows directly to set up state. Code under test always writes through the write helper.
- A helper that writes records needs at least one test for each kind of table it serves (organisation-level, project-level, and the project table itself).
- Side effects (email, webhooks, notifications, jobs) are only queued inside the write's own transaction; sending happens later in the worker, never in the request path.
- Only `src/sensitive/` touches `person_sensitive`, `user_access_profile` and `access_grant` (`service.ts` is the door to the first); other code calls the service.
- Reads of person and user list their columns explicitly; never select the whole row. `db/whole-row-scan.test.ts` fails on any whole-row read.
- A party to a contract always sees that contract, its terms and its amounts (`isContractParty`); being a party never grants writes.
- A refusal never reveals a field the caller can't see: gate the whole field set, not the case where a hidden value exists.
- Access needs and medical data are read only through live, person-approved grants; the sensitive-read permission alone is never enough. Audit details for them carry counts, never field names.
- Access denials are audited for sensitive data and legal holds; other modules don't audit denials.
- Where a denial is audited, the event is written before the typed error is thrown. Callers catch the error inside the transaction and commit, so the audit event survives.
- Tenant tables are defined with `tenantTable()`, never bare `pgTable`.
- Permission checks run only on the server through the policy engine.
- Organisation role grants reach projects only with `reach = 'all-projects'`, never for sensitive permissions.
- A service that edits roles or grants calls `assertRoleEditable` / `assertGrantEditable` first; the managed-role triggers are the backstop, not the check.
- Every permission-protected endpoint gets a test proving 403 without access and no sensitive fields without `sensitive:read`.
- A self-service endpoint (it acts only on the signed-in user's own account, so there is no permission to lack) gets tests proving 401 without a session, 403 for a foreign `Origin` on a request that changes data, and 403 `account-recovery-required` for a recovery-scope session unless the route says `allowedInRecovery`.
- Public endpoints (`auth: 'none'`) test identical failure answers and their rate limit.
- A string from a caller never indexes a plain object and never goes through `in`. Use Object.hasOwn, a Map, or check it against the constant list first.
- A guard that checks for live rows pointing at a record locks them (FOR UPDATE on the record, FOR SHARE on the reference) so a concurrent write can't slip past it.
- A service that writes rows derived from a row it has just read holds that row `FOR SHARE` (or stronger) until commit, so a concurrent delete can't strand the derived rows.
- Lock order. Every writer takes its locks in this order, or concurrent writes can deadlock:
  1. The change counter, before any row lock: `lockProjectChanges` for a record of a project, `lockOrganisationChanges` for a record of the organisation alone. A new organisation or project takes its own counter after its row exists.
  2. Then invite or reset rows. A writer that already holds a user row never waits for an invite or reset row: it reads them with SKIP LOCKED.
  3. Then the user row. Take it FOR UPDATE when the decision depends on rows that reference the user (memberships, sign-in methods), and in every service that ends a user's sessions in bulk: only FOR UPDATE blocks the foreign-key lock their inserts take, and the key-share lock `createApiToken`, `createInvite` and `createAccessReset` hold while they check the calling session. Otherwise lockUser's default.
  4. Then that user's session rows. `requireLiveSession` reads the calling session `FOR SHARE`.
  5. Then that user's token rows.
  6. Then that user's access profile row.
- A service that changes sign-in, or hands out a link or a token, re-reads the calling session right after `lockUser`.

## Code rules

- Routes validate input with Zod schemas and never return core errors directly; the error table in `packages/api/src/errors.ts` maps them.
- The API package never imports drizzle-orm; it calls core services.
- Every new route declares `auth`; the default is `required`. Cookie requests that change data must pass the Origin check.
- Every route that creates a session passes the Origin check, with or without a cookie.
- Routes refuse API tokens unless they declare `tokenAccess`; credential, account and token-management routes never do. A token passes a sensitive permission check only through its explicit sensitive scope, with the organisation's sensitive-token switch on.
- Status codes: 401 = not signed in; 403 = signed in but not allowed; 404 for by-id lookups where existence must not leak.
- Login failures always answer the same 401 `sign-in-failed`; never reveal which part failed.
- Log lines use the logger's known keys (req, res, err) or plain scalar fields; never log whole objects or request data.
- Don't run regexes with nested or overlapping quantifiers on request data; parse headers with plain string operations. Zod's built-in formats are fine.

## Comments and docs

- Comments explain why, not what: the reason, the rule, the edge case. Don't restate the code.
- Every exported function, type and table has a short JSDoc: what it does, who may call it, what it throws, and any permission or privacy rule.
- `src/jsdoc.test.ts` enforces JSDoc on every export.
- Privacy, permission, retention and legal rules name their source (spec section or decision record).
- Hand-written SQL in migrations has a comment above each block saying why it exists.
- Each package and module folder has a short README.md: purpose, main entry points, how to test.
- Update comments in the same commit as the code they describe.

## Privacy rule

> crew personal data (medical, dietary, accessibility, emergency, IDs, bank, agent) is never returned to users who don't need it, never logged, never emailed.

## Test data

Only the fictional demo production _The Last Withdrawal_ or invented data. Never real people's data.

## Workflow

- One prompt = one small PR. Conventional commits, one focused commit per task.
- Commits are authored with the maintainer's GitHub no-reply address, never as Claude and never with a Co-Authored-By trailer.
- Branches are named `type/pNN-slug`, for example `docs/p01b-claude-md`.
- British spelling (organisation, licence) in code identifiers and docs.
- Run the full test suite before every commit.
- Tests that pin a list (audit categories, routes, errors, throttle) change in the same commit as the list.
- Tests never rely on row order unless the query has ORDER BY; sort by id (UUIDv7) before comparing rows.
- Test helpers that read server-wide views (`pg_locks`, `pg_stat_activity`) filter on the current database.
- Before deliberately breaking code to check that a test catches it, commit or stash your work first, and undo the break with git, not by copying a backup file back.
- If `node -v` does not match `.nvmrc`, or `pnpm` will not run, stop and tell the maintainer. Do not run the tools another way.
- In a cloud session you may install the `.nvmrc` version with nvm. Never run the tools on another version.
- Ask before any change not listed in the prompt, and before adding any dependency the prompt does not name.
- Read only the files a task needs; do not explore the repo for context.
- Push branches by literal name. Never build a push refspec from a shell variable: an empty one deletes a remote branch.
- Open the PR; never merge it.
- After a PR merges: GitHub deletes the remote branch automatically; delete the local branch with `git branch -d`.
- Report back after every prompt: what was done, anything surprising, and rules you think are missing (as questions, not edits).

## Prototype

Read-only reference at tag `prototype-final`. Port only what a prompt names.

## Never commit

`99_INTERNAL_ONLY/`, secrets, `.env` files, or reasons behind business or licensing choices.

## Commands

- Install: `pnpm install`
- Test: `pnpm test` (PGlite only)
- Test on PostgreSQL too: `DATABASE_URL=postgres://user:pass@host:5432/postgres pnpm test`; tests create and drop their own throwaway databases.
- No local PostgreSQL? See "Run the tests with Docker" in `README.md`.
- Start the API (development): `DATABASE_URL=postgres://user:pass@host:5432/dbname pnpm --filter @osfpm/api start`, with `OSFPM_SECRET_KEY` and `OSFPM_PUBLIC_URL` set (the secret key and a local PostgreSQL: "Start the API" in `README.md`); settings are in `packages/api/README.md`
- Admin command line: `pnpm --dir packages/api admin <command>` (`info`, `doctor`, `emergency-access`, `revoke-sessions`, `run-cleanups`); see "Admin command line" in `packages/api/README.md`. Use `--dir`, not `--filter`: `pnpm --filter` turns every failure into exit code 1.
- Test the API only: `pnpm test packages/api` (it runs on PGlite, and on PostgreSQL too when `DATABASE_URL` is set)
- Lint: `pnpm lint`
- Format: `pnpm format` (check only: `pnpm format:check`)
- Typecheck: `pnpm typecheck`
- Node and pnpm versions: `.nvmrc` and `packageManager` in root `package.json` are the only source; don't repeat version numbers elsewhere.
