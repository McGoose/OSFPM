-- SIMPLIFY-1a: the server no longer has an identity key, so the public half it stored
-- on the installation row has nothing to compare with. The statement is as drizzle-kit
-- generated it; only this comment is written by hand. Nothing here changes security
-- state: the column held a public key and was never read for a decision after the
-- identity key was removed. The row's id (the server's id) is not a key and stays.
ALTER TABLE "installation" DROP COLUMN "server_public_key";
