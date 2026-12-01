-- Fixes from the security review (SEC-01a). The statements below are as drizzle-kit
-- generated them; only the comments are written by hand.
--
-- Two checks are replaced, so they are dropped first and added again further down,
-- once what they refer to exists. `api_token`'s list of revoke reasons gains
-- `recovery-used` and `password-changed`: a recovery-code sign-in and a replaced
-- password now end the person's tokens (SIGNIN-4). The CHECK is built from that
-- list, so it is replaced.
--
-- A used admin reset link now revokes the invites the person made, as the system
-- (LINKS-1). `invite_revoked_pair_check` only knew `revoked_by`, so it is replaced
-- with the same pair of checks `access_reset` got in 0040.
ALTER TABLE "api_token" DROP CONSTRAINT "api_token_revoke_reason_check";--> statement-breakpoint
ALTER TABLE "invite" DROP CONSTRAINT "invite_revoked_pair_check";--> statement-breakpoint
-- Who revoked an invite, when it was not a person. Existing revocations were all
-- by a person, so the default (false) is true of every row.
ALTER TABLE "invite" ADD COLUMN "revoked_by_system" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- The reason list again, with the two new ones. A token ended this way has no
-- `revoked_by`: the server acted, and the reason says why.
ALTER TABLE "api_token" ADD CONSTRAINT "api_token_revoke_reason_check" CHECK ("api_token"."revoke_reason" is null or "api_token"."revoke_reason" in ('manual', 'switch-off', 'access-reset', 'membership-ended', 'admin-action', 'recovery-used', 'password-changed'));--> statement-breakpoint
-- A revocation names a person or the system, never both. With the pair check added
-- below, a revoked invite has exactly one revoker.
ALTER TABLE "invite" ADD CONSTRAINT "invite_revoker_one_check" CHECK ("invite"."revoked_by" is null or not "invite"."revoked_by_system");--> statement-breakpoint
-- The pair check again, under its own name, for both kinds of revoker: an invite is
-- revoked when, and only when, a person or the system is named as the revoker.
ALTER TABLE "invite" ADD CONSTRAINT "invite_revoked_pair_check" CHECK (("invite"."revoked_at" is null) = ("invite"."revoked_by" is null and not "invite"."revoked_by_system"));