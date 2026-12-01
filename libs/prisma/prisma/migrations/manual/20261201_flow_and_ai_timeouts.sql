-- Two things that never expired, and should have.
--
-- A half-finished flow was picked up from wherever the customer left it, however long
-- ago that was. Someone who stopped answering a form on Monday and said "hi" the
-- following Saturday was handed question four of a conversation they had forgotten, with
-- no way for the flow's author to say otherwise. How long a part-finished run stays
-- resumable is now a setting on the flow's own Start step, inside its saved canvas, so
-- there is no column for it here. What there was no room for at all is the state an
-- expired run ends in: it is neither completed nor handed to a person, and calling it
-- either would make the chatbot export lie about where customers actually stop.
ALTER TYPE "FlowRunStatus" ADD VALUE IF NOT EXISTS 'ABANDONED';

-- And the assistant read the conversation with no window on it, so a customer returning
-- days later was answered in the context of whatever they had been discussing before.
-- Minutes, so it can be set to anything from an hour to a month; 720 is twelve hours.
ALTER TABLE businesses ADD COLUMN IF NOT EXISTS "aiMemoryMinutes" INTEGER NOT NULL DEFAULT 720;
