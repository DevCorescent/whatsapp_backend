-- A support ticket being raised is one of the few things people actually want to be told
-- about, and it was the one event with no notification type at all — so nothing was ever
-- sent for it, with or without a preference.
--
-- ADD VALUE cannot run inside a transaction block on older servers, so apply this file on
-- its own: psql "$DATABASE_URL&sslrootcert=system" -f 20261219_ticket_created_notification.sql
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'TICKET_CREATED';
