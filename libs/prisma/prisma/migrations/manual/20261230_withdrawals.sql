-- A reseller asking for their earned commission to be paid out. Additive only.
CREATE TABLE IF NOT EXISTS "withdrawals" (
  "id"            TEXT NOT NULL PRIMARY KEY,
  "tenantId"      TEXT NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "amountMinor"   INTEGER NOT NULL,
  "payTo"         JSONB NOT NULL,
  "status"        TEXT NOT NULL DEFAULT 'REQUESTED',
  "reference"     TEXT,
  "note"          TEXT,
  "requestedById" TEXT,
  "decidedById"   TEXT,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "decidedAt"     TIMESTAMP(3)
);
CREATE INDEX IF NOT EXISTS "withdrawals_tenantId_createdAt_idx" ON "withdrawals" ("tenantId", "createdAt");
CREATE INDEX IF NOT EXISTS "withdrawals_status_createdAt_idx" ON "withdrawals" ("status", "createdAt");
