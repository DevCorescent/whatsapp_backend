-- Token limits a super-admin can actually set.
--
-- AI was capped in "credits", meaning requests, which is not a unit of anything: one long
-- auto-reply costs ten times what an answer check does and a plan priced in requests
-- charges the same for both. There was also no way to say "unlimited for this one
-- account", no per-chat ceiling to stop one customer spending a month's allowance, and no
-- way to hand somebody tokens for free.
ALTER TABLE "plans"
  ADD COLUMN IF NOT EXISTS "aiTokenLimit"    INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "aiTokensPerChat" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "subscriptions"
  ADD COLUMN IF NOT EXISTS "aiTokensUsed"      INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "aiTokensGranted"   INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "aiTokensUnlimited" BOOLEAN NOT NULL DEFAULT false;
