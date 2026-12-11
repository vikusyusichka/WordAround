-- Paid Premium for the Worker (D1 database `wordaround-usage`, binding USAGE_DB).
-- One row per Firebase account that ever started a Paddle checkout or subscription.
-- Written ONLY by the Paddle webhook (src/billing.js) and the checkout call (customer id);
-- the browser can read it through GET /api/billing/status but never write it.
-- Apply with: wrangler d1 execute wordaround-usage --remote --file schema/entitlements.sql
CREATE TABLE IF NOT EXISTS entitlements (
  uid                    TEXT    PRIMARY KEY,         -- Firebase uid
  status                 TEXT    NOT NULL DEFAULT 'none',
                                                      -- none | trialing | active | past_due | paused | canceled
  plan                   TEXT,                        -- monthly | yearly
  trial_used             INTEGER NOT NULL DEFAULT 0,  -- 1 once any subscription existed: one free month per account
  trial_ends_at          INTEGER,                     -- epoch millis, while the free month runs
  period_ends_at         INTEGER,                     -- epoch millis, end of the paid (or trial) period
  cancel_at_period_end   INTEGER NOT NULL DEFAULT 0,  -- 1 = cancelled, Premium until period_ends_at
  past_due_since         INTEGER,                     -- epoch millis the renewal payment first failed
  paddle_customer_id     TEXT,                        -- ctm_…
  paddle_subscription_id TEXT,                        -- sub_…
  updated_at             INTEGER NOT NULL DEFAULT 0   -- epoch millis of the newest Paddle event applied
);

CREATE INDEX IF NOT EXISTS entitlements_subscription ON entitlements (paddle_subscription_id);
CREATE INDEX IF NOT EXISTS entitlements_customer ON entitlements (paddle_customer_id);

-- Server caps (src/limits.js) read one account's counts for the current month;
-- ai_usage's key starts with the day, so this index keeps that read to the account's own rows.
CREATE INDEX IF NOT EXISTS ai_usage_uid_day ON ai_usage (uid, day);
