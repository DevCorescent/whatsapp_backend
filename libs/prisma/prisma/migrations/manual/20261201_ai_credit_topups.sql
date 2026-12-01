-- Credits bought on top of the plan's monthly allowance.
--
-- A plan includes a number of AI replies per period and stopped dead at it: there was
-- nothing to buy and no way to ask, so an account that ran out simply had no AI until the
-- period rolled over. These are spent only once the plan's own allowance is used up, and
-- they do not expire with the period — somebody who paid for a thousand replies has a
-- thousand replies, not a thousand replies before Tuesday. So the renewal that zeroes
-- aiCreditsUsed must leave this column alone.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS "aiCreditsExtra" INTEGER NOT NULL DEFAULT 0;
