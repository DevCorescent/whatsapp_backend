-- Comments on a ticket, and more than one ticket per conversation.
--
-- The unique index allowed a chat exactly one ticket for its whole life, so the second one
-- raised for the same customer failed, even after the first was closed.
CREATE TABLE IF NOT EXISTS "ticket_comments" (
  "id"        TEXT NOT NULL PRIMARY KEY,
  "tenantId"  TEXT NOT NULL,
  "ticketId"  TEXT NOT NULL REFERENCES "tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "authorId"  TEXT REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "body"      TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "ticket_comments_ticketId_createdAt_idx" ON "ticket_comments" ("ticketId", "createdAt");

CREATE INDEX IF NOT EXISTS "tickets_conversationId_idx" ON "tickets" ("conversationId");

DROP INDEX IF EXISTS "tickets_conversationId_key";
