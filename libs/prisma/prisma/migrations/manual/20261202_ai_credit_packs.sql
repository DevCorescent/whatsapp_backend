-- What a pack of extra AI replies contains, and what it costs.
--
-- This was a constant in the source, so changing a price needed a developer and a
-- release — the wrong shape for a decision the platform owner makes commercially. The
-- constant stays as a fallback for an installation whose table has never been filled in,
-- because a billing screen offering nothing at all looks broken rather than unconfigured.
--
-- Deleting a pack is safe: a Payment keeps the amount actually charged and the credits it
-- bought are already on the subscription, so nothing reads a pack back after the sale.
CREATE TABLE IF NOT EXISTS ai_credit_packs (
  id           TEXT PRIMARY KEY,
  credits      INTEGER NOT NULL,
  "priceMinor" INTEGER NOT NULL,
  "isActive"   BOOLEAN NOT NULL DEFAULT true,
  "sortOrder"  INTEGER NOT NULL DEFAULT 0,
  "createdAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt"  TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
