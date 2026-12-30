-- A white-label reseller's own Razorpay / Stripe account, and one row per payment attempt.
--
-- Additive only: nothing existing is changed apart from a nullable column on payments.
CREATE TABLE IF NOT EXISTS "payment_gateways" (
  "id"            TEXT NOT NULL PRIMARY KEY,
  "tenantId"      TEXT NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "provider"      TEXT NOT NULL,
  "keyId"         TEXT,
  "secret"        TEXT NOT NULL,
  "webhookSecret" TEXT,
  "isActive"      BOOLEAN NOT NULL DEFAULT true,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_gateways_tenantId_provider_key" ON "payment_gateways" ("tenantId", "provider");

CREATE TABLE IF NOT EXISTS "payment_orders" (
  "id"                TEXT NOT NULL PRIMARY KEY,
  "tenantId"          TEXT NOT NULL REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "collectorId"       TEXT,
  "gatewayId"         TEXT,
  "provider"          TEXT NOT NULL,
  "providerOrderId"   TEXT NOT NULL,
  "providerPaymentId" TEXT,
  "purpose"           TEXT NOT NULL,
  "amountMinor"       INTEGER NOT NULL,
  "currency"          TEXT NOT NULL DEFAULT 'inr',
  "details"           JSONB NOT NULL DEFAULT '{}',
  "status"            TEXT NOT NULL DEFAULT 'CREATED',
  "createdAt"         TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "paidAt"            TIMESTAMP(3)
);
CREATE UNIQUE INDEX IF NOT EXISTS "payment_orders_providerOrderId_key" ON "payment_orders" ("providerOrderId");
CREATE INDEX IF NOT EXISTS "payment_orders_collectorId_status_paidAt_idx" ON "payment_orders" ("collectorId", "status", "paidAt");
CREATE INDEX IF NOT EXISTS "payment_orders_tenantId_createdAt_idx" ON "payment_orders" ("tenantId", "createdAt");

ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "collectorId" TEXT;
