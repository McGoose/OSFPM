-- Fixes from the security review (SEC-01a). The statements below are as drizzle-kit
-- generated them; only the comments are written by hand.
--
-- A used admin reset link now revokes the invites the person made, as the system
-- (LINKS-1). `invite_revoked_pair_check` only knew `revoked_by`, so it is dropped
-- here and added again below, once the column it refers to exists, with the same
-- pair of checks `access_reset` got in 0040.
ALTER TABLE "invite" DROP CONSTRAINT "invite_revoked_pair_check";--> statement-breakpoint
-- Who revoked an invite, when it was not a person. Existing revocations were all
-- by a person, so the default (false) is true of every row.
ALTER TABLE "invite" ADD COLUMN "revoked_by_system" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- A revocation names a person or the system, never both. With the pair check added
-- below, a revoked invite has exactly one revoker.
ALTER TABLE "invite" ADD CONSTRAINT "invite_revoker_one_check" CHECK ("invite"."revoked_by" is null or not "invite"."revoked_by_system");--> statement-breakpoint
-- The pair check again, under its own name, for both kinds of revoker: an invite is
-- revoked when, and only when, a person or the system is named as the revoker.
ALTER TABLE "invite" ADD CONSTRAINT "invite_revoked_pair_check" CHECK (("invite"."revoked_at" is null) = ("invite"."revoked_by" is null and not "invite"."revoked_by_system"));