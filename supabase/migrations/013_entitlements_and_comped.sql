-- Entitlements hardening + comped accounts
-- Fixes a billing bypass: 002_subscriptions.sql defaulted plan to 'pro' and the
-- signup trigger inserted only (user_id, status='none'), so every new signup
-- landed as plan='pro' / status='none' and got Pro features without ever paying.

-- 1. New signups should default to the free 'basic' plan, not 'pro'.
ALTER TABLE subscriptions ALTER COLUMN plan SET DEFAULT 'basic';

-- 2. Flag for manually-granted (comped) Pro accounts that bypass the paid check.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS is_comped BOOLEAN NOT NULL DEFAULT false;

-- 3. Detect manually-granted (comped) accounts. ORDERING IS LOAD-BEARING: this
--    MUST run BEFORE the demotion in step 4, otherwise the demotion rewrites the
--    very rows we are trying to identify and the flag can never be recovered.
--
--    Detection is deliberately broad because the historical access-code
--    redemption path upserted only {status:'active', plan:'pro'} — it never wrote
--    current_period_end, so the far-future sentinel below matches almost nothing
--    in practice. The reliable signal is the absence of a Stripe subscription: a
--    genuinely paying Pro subscriber always has a stripe_subscription_id, so a
--    row that is pro + active/trialing with a NULL stripe_subscription_id can
--    only have been granted by hand.
UPDATE subscriptions
SET is_comped = true
WHERE (plan = 'pro' AND status IN ('active', 'trialing') AND stripe_subscription_id IS NULL)
   OR current_period_end >= '2090-01-01';

-- 4. Safe backfill: only demote never-paid rows (status='none') that are still
--    marked 'pro'. Paid/canceled/past_due rows are left untouched, and comped
--    rows flagged in step 3 are explicitly skipped so a manual grant is never
--    silently revoked by this migration.
UPDATE subscriptions SET plan='basic' WHERE status='none' AND plan='pro' AND is_comped = false;

-- 5. Recreate the signup trigger function so new rows insert plan explicitly as
--    'basic' (status stays 'none'). Identical to the original otherwise; keeps
--    SECURITY DEFINER. CREATE OR REPLACE preserves the existing trigger binding,
--    so the trigger itself does not need to be recreated.
CREATE OR REPLACE FUNCTION handle_new_user_subscription()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO public.subscriptions (user_id, status, plan)
  VALUES (
    NEW.id,
    'none',
    'basic'
  );
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;
