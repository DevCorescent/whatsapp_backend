-- When the assistant answers, rather than only whether it is switched on.
--
-- "AI auto-reply on" used to mean "answer every message no flow handled", which is right
-- for a business running the bot as its front door and wrong for one whose agents want
-- the first word. A flow's Start step has had eight trigger choices all along; the
-- assistant had none.
ALTER TABLE "businesses"
  ADD COLUMN IF NOT EXISTS "aiTrigger"         TEXT      NOT NULL DEFAULT 'INBOUND',
  ADD COLUMN IF NOT EXISTS "aiTriggerKeywords" TEXT[]    NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS "aiOffHoursOnly"    BOOLEAN   NOT NULL DEFAULT false;
