-- What the model actually costs, per call.
--
-- AI was metered as one credit per request, which cannot answer "what did this enquiry
-- cost us". The provider returns a token count on every reply; it was discarded.
CREATE TABLE IF NOT EXISTS "ai_usage" (
  "id"               TEXT         NOT NULL,
  "tenantId"         TEXT         NOT NULL,
  "businessId"       TEXT         NOT NULL,
  "purpose"          TEXT         NOT NULL,
  "model"            TEXT         NOT NULL,
  "promptTokens"     INTEGER      NOT NULL DEFAULT 0,
  "completionTokens" INTEGER      NOT NULL DEFAULT 0,
  "totalTokens"      INTEGER      NOT NULL DEFAULT 0,
  "conversationId"   TEXT,
  "leadId"           TEXT,
  "flowId"           TEXT,
  "createdAt"        TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ai_usage_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ai_usage_tenantId_createdAt_idx"   ON "ai_usage" ("tenantId", "createdAt");
CREATE INDEX IF NOT EXISTS "ai_usage_businessId_createdAt_idx" ON "ai_usage" ("businessId", "createdAt");
CREATE INDEX IF NOT EXISTS "ai_usage_conversationId_idx"       ON "ai_usage" ("conversationId");
CREATE INDEX IF NOT EXISTS "ai_usage_leadId_idx"               ON "ai_usage" ("leadId");
