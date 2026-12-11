/**
 * WordAround Worker — who has paid Premium (D1 table `entitlements`).
 *
 * The Paddle webhook (billing.js) is the only writer of the subscription
 * fields; everything else only reads. Table: schema/entitlements.sql, in the
 * same database as the usage counts (binding USAGE_DB).
 */

/** Statuses that give Premium while the period runs. */
const PREMIUM_STATUSES = new Set(["trialing", "active"]);

/** A failed renewal keeps Premium this long while Paddle retries the card. */
export const PAST_DUE_GRACE_MS = 3 * 86_400_000;

/* Paddle renews at the period end and sends the new period a little later;
   without some slack a paying person would drop to free for those minutes. */
export const PERIOD_LEEWAY_MS = 60 * 60_000;

/** The account's row, or null. */
export const readEntitlement = async (db, uid) => {
  if (!db || !uid) return null;
  return (await db.prepare("SELECT * FROM entitlements WHERE uid = ?1").bind(uid).first()) ?? null;
};

/** True when this row gives Premium at `now` (epoch millis). */
export const isPremiumRow = (row, now) => {
  if (!row) return false;
  const periodEnd = typeof row.period_ends_at === "number" ? row.period_ends_at : null;
  if (PREMIUM_STATUSES.has(row.status)) {
    return periodEnd === null || now < periodEnd + PERIOD_LEEWAY_MS;
  }
  if (row.status === "past_due") {
    const since = row.past_due_since ?? row.updated_at ?? 0;
    return now < since + PAST_DUE_GRACE_MS;
  }
  return false;
};

/** Does this signed-in account have Premium now? */
export const isPremium = async (env, uid, now = Date.now()) =>
  isPremiumRow(await readEntitlement(env?.USAGE_DB, uid), now);

/** The uid a Paddle subscription or customer belongs to, from earlier events. */
export const findUid = async (db, { subscriptionId, customerId }) => {
  if (subscriptionId) {
    const row = await db
      .prepare("SELECT uid FROM entitlements WHERE paddle_subscription_id = ?1 LIMIT 1")
      .bind(subscriptionId)
      .first();
    if (row?.uid) return row.uid;
  }
  if (customerId) {
    const row = await db
      .prepare("SELECT uid FROM entitlements WHERE paddle_customer_id = ?1 LIMIT 1")
      .bind(customerId)
      .first();
    if (row?.uid) return row.uid;
  }
  return null;
};

/**
 * Writes a subscription's state, from a Paddle event. Every subscription uses
 * up the free month (trial_used = 1), whether it started with one or not.
 *
 * Paddle does not promise the order of webhooks, so an event older than the
 * one already applied is ignored. An event about some OTHER subscription that
 * would take Premium away (e.g. the late "canceled" of an old subscription)
 * does not overwrite a running one.
 *
 * @returns {Promise<boolean>} whether the row changed
 */
export const applySubscription = async (db, uid, sub) => {
  const result = await db
    .prepare(
      `INSERT INTO entitlements (uid, status, plan, trial_used, trial_ends_at, period_ends_at,
         cancel_at_period_end, past_due_since, paddle_customer_id, paddle_subscription_id, updated_at)
       VALUES (?1, ?2, ?3, 1, ?4, ?5, ?6, CASE WHEN ?2 = 'past_due' THEN ?9 END, ?7, ?8, ?9)
       ON CONFLICT (uid) DO UPDATE SET
         status = excluded.status,
         plan = COALESCE(excluded.plan, entitlements.plan),
         trial_used = 1,
         trial_ends_at = excluded.trial_ends_at,
         period_ends_at = excluded.period_ends_at,
         cancel_at_period_end = excluded.cancel_at_period_end,
         past_due_since = CASE WHEN excluded.status = 'past_due'
           THEN COALESCE(CASE WHEN entitlements.status = 'past_due' THEN entitlements.past_due_since END,
                         excluded.past_due_since)
           END,
         paddle_customer_id = COALESCE(excluded.paddle_customer_id, entitlements.paddle_customer_id),
         paddle_subscription_id = excluded.paddle_subscription_id,
         updated_at = excluded.updated_at
       WHERE excluded.updated_at >= entitlements.updated_at
         AND NOT (
           entitlements.paddle_subscription_id IS NOT NULL
           AND entitlements.paddle_subscription_id <> excluded.paddle_subscription_id
           AND entitlements.status IN ('trialing', 'active', 'past_due')
           AND excluded.status NOT IN ('trialing', 'active', 'past_due')
         )`,
    )
    .bind(
      uid,
      sub.status,
      sub.plan ?? null,
      sub.trialEndsAt ?? null,
      sub.periodEndsAt ?? null,
      sub.cancelAtPeriodEnd ? 1 : 0,
      sub.customerId ?? null,
      sub.subscriptionId ?? null,
      sub.occurredAt,
    )
    .run();
  return (result?.meta?.changes ?? result?.changes ?? 0) > 0;
};

/**
 * Remembers which Paddle customer (and subscription) an account is, without
 * touching its status — from checkout and from `transaction.completed`, so a
 * subscription event without our custom data can still be matched.
 */
export const linkPaddleIds = async (db, uid, { customerId, subscriptionId }) => {
  if (!customerId && !subscriptionId) return;
  await db
    .prepare(
      `INSERT INTO entitlements (uid, paddle_customer_id, paddle_subscription_id) VALUES (?1, ?2, ?3)
       ON CONFLICT (uid) DO UPDATE SET
         paddle_customer_id = COALESCE(excluded.paddle_customer_id, entitlements.paddle_customer_id),
         paddle_subscription_id = COALESCE(entitlements.paddle_subscription_id, excluded.paddle_subscription_id)`,
    )
    .bind(uid, customerId ?? null, subscriptionId ?? null)
    .run();
};
