-- Tell the account owner when their AI model stops working.
--
-- A provider withdrew a model that one workspace had selected. Every reply came back 404,
-- every customer got silence, and the only trace was a line in our own server log — which
-- the business that owns the account cannot see. Recorded here so their own settings
-- screen can say it, and so a notification can be sent once rather than on every message.
ALTER TABLE "businesses"
  ADD COLUMN IF NOT EXISTS "aiModelError"   TEXT,
  ADD COLUMN IF NOT EXISTS "aiModelErrorAt" TIMESTAMP(3);
