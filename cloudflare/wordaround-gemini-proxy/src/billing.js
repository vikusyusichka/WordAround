/**
 * WordAround Worker — paid Premium through Paddle Billing.
 *
 *   GET  /api/billing/status    signed in            → { premium, status, plan, trialEndsAt, renewsAt,
 *                                                        cancelAtPeriodEnd, trialAvailable }
 *   POST /api/billing/checkout  signed in, { plan }  → { transactionId }   (opened by Paddle.js on the site)
 *   POST /api/billing/portal    signed in            → { url }             (Paddle's customer portal)
 *   POST /api/billing/webhook   Paddle only, signed  → { received: true }
 *
 * The uid always comes from the verified Firebase token (auth.js), never from
 * the request body. Who has Premium is decided only by Paddle's signed
 * webhooks, stored in D1 (entitlements.js).
 *
 * Vars (wrangler.toml):  PADDLE_ENV  "sandbox" (default) | "production"
 *                        PADDLE_PRICE_MONTHLY, PADDLE_PRICE_MONTHLY_TRIAL,
 *                        PADDLE_PRICE_YEARLY,  PADDLE_PRICE_YEARLY_TRIAL   (pri_…; not secret)
 * Secrets:               PADDLE_API_KEY         (server-side API key)
 *                        PADDLE_WEBHOOK_SECRET  (the notification destination's secret key)
 */

import {
  applySubscription,
  findUid,
  isPremiumRow,
  linkPaddleIds,
  readEntitlement,
} from "./entitlements.js";

export const BILLING_PREFIX = "/api/billing/";
export const BILLING_WEBHOOK_PATH = "/api/billing/webhook";

/** Paddle rejects anything signed longer ago than this (replays). */
const SIGNATURE_MAX_AGE_SECONDS = 300;

const PLANS = new Set(["monthly", "yearly"]);

const SUBSCRIPTION_EVENTS = new Set([
  "subscription.created",
  "subscription.updated",
  "subscription.activated",
  "subscription.trialing",
  "subscription.past_due",
  "subscription.canceled",
  "subscription.paused",
  "subscription.resumed",
  "subscription.imported",
]);

const KNOWN_STATUSES = new Set(["trialing", "active", "past_due", "paused", "canceled"]);

// MARK: - Routing

/**
 * Handles every /api/billing/* path. `auth` is what withAuth found:
 * `{ uid }` (null when signed out). `deps` is a test seam: { fetch, now }.
 */
export const handleBilling = async (request, env, auth = {}, deps = {}) => {
  const { pathname } = new URL(request.url);
  const now = (deps.now ?? Date.now)();

  if (pathname === BILLING_WEBHOOK_PATH) {
    if (request.method !== "POST") return json({ error: "Only POST is supported." }, 405);
    return handleWebhook(request, env, now);
  }

  const db = env.USAGE_DB;
  if (!db) return json({ error: "Billing is not set up." }, 503);
  if (!auth.uid) return json({ error: "Sign in to continue." }, 401);

  if (pathname === `${BILLING_PREFIX}status`) {
    if (request.method !== "GET") return json({ error: "Only GET is supported." }, 405);
    return json(statusFor(await readEntitlement(db, auth.uid), now), 200);
  }
  if (request.method !== "POST") return json({ error: "Only POST is supported." }, 405);
  if (pathname === `${BILLING_PREFIX}checkout`) return handleCheckout(request, env, auth.uid, now, deps);
  if (pathname === `${BILLING_PREFIX}portal`) return handlePortal(env, auth.uid, deps);
  return json({ error: "Not found." }, 404);
};

// MARK: - Status

/** What GET /api/billing/status answers for this row (null = never subscribed). */
export const statusFor = (row, now) => {
  const status = KNOWN_STATUSES.has(row?.status) ? row.status : "none";
  const running = status === "trialing" || status === "active" || status === "past_due";
  return {
    premium: isPremiumRow(row, now),
    status,
    plan: row?.plan === "monthly" || row?.plan === "yearly" ? row.plan : null,
    trialEndsAt: status === "trialing" ? (row.trial_ends_at ?? null) : null,
    /* The next charge, or the last Premium day when it will not renew. */
    renewsAt: running ? (row.period_ends_at ?? null) : null,
    cancelAtPeriodEnd: running && row.cancel_at_period_end === 1,
    trialAvailable: !row?.trial_used,
  };
};

// MARK: - Checkout

const priceFor = (env, plan, withTrial) => {
  const name = `PADDLE_PRICE_${plan.toUpperCase()}${withTrial ? "_TRIAL" : ""}`;
  const value = env[name];
  return typeof value === "string" && value.trim() ? value.trim() : null;
};

const handleCheckout = async (request, env, uid, now, deps) => {
  const body = await request.json().catch(() => ({}));
  const plan = body?.plan;
  if (!PLANS.has(plan)) return json({ error: "Choose the monthly or the yearly plan." }, 400);

  const row = await readEntitlement(env.USAGE_DB, uid);
  if (isPremiumRow(row, now)) {
    return json({ error: "You already have Premium. Manage it from your subscription page." }, 409);
  }

  /* One free month per account: once any subscription existed, the price
     without a trial period is used. */
  const withTrial = !row?.trial_used;
  const priceId = priceFor(env, plan, withTrial);
  if (!priceId || !env.PADDLE_API_KEY) return json({ error: "Payment is not set up yet." }, 503);

  const transaction = {
    items: [{ price_id: priceId, quantity: 1 }],
    /* Copied by Paddle onto the subscription, so the webhook knows whose it is. */
    custom_data: { uid },
  };
  if (row?.paddle_customer_id) transaction.customer_id = row.paddle_customer_id;

  try {
    const { data } = await paddle(env, "POST", "/transactions", transaction, deps);
    if (typeof data?.id !== "string") throw new Error("no transaction id");
    return json({ transactionId: data.id }, 200);
  } catch (error) {
    console.warn("paddle checkout failed:", messageOf(error));
    return json({ error: "Could not start the payment. Please try again." }, 502);
  }
};

// MARK: - Portal

const handlePortal = async (env, uid, deps) => {
  const row = await readEntitlement(env.USAGE_DB, uid);
  if (!row?.paddle_customer_id) return json({ error: "No subscription found." }, 404);
  if (!env.PADDLE_API_KEY) return json({ error: "Payment is not set up yet." }, 503);
  try {
    const { data } = await paddle(
      env,
      "POST",
      `/customers/${encodeURIComponent(row.paddle_customer_id)}/portal-sessions`,
      row.paddle_subscription_id ? { subscription_ids: [row.paddle_subscription_id] } : {},
      deps,
    );
    const url = data?.urls?.general?.overview;
    if (typeof url !== "string" || !url.startsWith("https://")) throw new Error("no portal url");
    return json({ url }, 200);
  } catch (error) {
    console.warn("paddle portal failed:", messageOf(error));
    return json({ error: "Could not open the subscription page. Please try again." }, 502);
  }
};

// MARK: - Webhook

/**
 * Verifies `Paddle-Signature: ts=<unix seconds>;h1=<hex>` — HMAC-SHA256 of
 * `${ts}:${rawBody}` with the destination's secret. Several h1 values are
 * allowed (Paddle sends two while a secret is being rotated).
 */
export const verifyPaddleSignature = async (rawBody, header, secret, now = Date.now()) => {
  if (!secret || typeof header !== "string") return false;
  let ts = null;
  const signatures = [];
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "ts") ts = value;
    else if (key === "h1") signatures.push(value.toLowerCase());
  }
  if (!ts || !/^\d{1,12}$/.test(ts) || signatures.length === 0) return false;
  if (Math.abs(now / 1000 - Number(ts)) > SIGNATURE_MAX_AGE_SECONDS) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}:${rawBody}`));
  const expected = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  /* Check every candidate, so the time taken does not tell which one matched. */
  let match = false;
  for (const signature of signatures) match = timingSafeEqual(signature, expected) || match;
  return match;
};

/** Constant time for equal-length strings; different lengths never match. */
const timingSafeEqual = (a, b) => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

const handleWebhook = async (request, env, now) => {
  const rawBody = await request.text();
  const ok = await verifyPaddleSignature(
    rawBody,
    request.headers.get("Paddle-Signature"),
    env.PADDLE_WEBHOOK_SECRET,
    now,
  );
  if (!ok) return json({ error: "Bad signature." }, 401);

  let event;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({ error: "Bad JSON." }, 400);
  }
  /* Without the database Paddle should retry later, so not a 2xx. */
  if (!env.USAGE_DB) return json({ error: "Billing is not set up." }, 503);

  try {
    await applyEvent(env.USAGE_DB, event, now);
  } catch (error) {
    console.error("paddle webhook failed:", messageOf(error));
    return json({ error: "Could not apply the event." }, 500);
  }
  return json({ received: true }, 200);
};

/** Applies one verified Paddle event. Exported for tests. */
export const applyEvent = async (db, event, now) => {
  const type = event?.event_type;
  const data = event?.data ?? {};
  const occurredAt = millis(event?.occurred_at) ?? now;

  if (type === "transaction.completed" || type === "transaction.paid") {
    const uid = validUid(data.custom_data?.uid);
    if (uid) {
      await linkPaddleIds(db, uid, { customerId: data.customer_id, subscriptionId: data.subscription_id });
    }
    return "linked";
  }

  if (!SUBSCRIPTION_EVENTS.has(type)) return "ignored";

  const sub = subscriptionFromPaddle(data, occurredAt);
  if (!sub) return "ignored";
  const uid =
    validUid(data.custom_data?.uid) ??
    (await findUid(db, { subscriptionId: sub.subscriptionId, customerId: sub.customerId }));
  if (!uid) {
    console.warn(`paddle ${type} for ${sub.subscriptionId}: no account found`);
    return "unmatched";
  }

  /* A second free month for the same account can only come from a checkout
     the Worker did not create (our checkout picks the price without a trial).
     It does not give Premium; cancel it in Paddle. */
  if (sub.status === "trialing") {
    const row = await readEntitlement(db, uid);
    if (row?.trial_used && row.paddle_subscription_id && row.paddle_subscription_id !== sub.subscriptionId) {
      console.warn(`paddle ${sub.subscriptionId}: second trial for one account refused`);
      return "refused";
    }
  }

  return (await applySubscription(db, uid, sub)) ? "applied" : "stale";
};

/** The fields we keep, from a Paddle subscription entity. */
export const subscriptionFromPaddle = (data, occurredAt) => {
  if (typeof data?.id !== "string" || !KNOWN_STATUSES.has(data.status)) return null;
  const interval = data.billing_cycle?.interval ?? data.items?.[0]?.price?.billing_cycle?.interval;
  const trialEnd = millis(data.items?.[0]?.trial_dates?.ends_at) ?? millis(data.current_billing_period?.ends_at);
  return {
    subscriptionId: data.id,
    customerId: typeof data.customer_id === "string" ? data.customer_id : null,
    status: data.status,
    plan: interval === "year" ? "yearly" : interval === "month" ? "monthly" : null,
    trialEndsAt: data.status === "trialing" ? trialEnd : null,
    periodEndsAt: millis(data.current_billing_period?.ends_at),
    cancelAtPeriodEnd: data.scheduled_change?.action === "cancel",
    occurredAt,
  };
};

// MARK: - Paddle API

const apiBase = (env) =>
  env.PADDLE_ENV === "production" ? "https://api.paddle.com" : "https://sandbox-api.paddle.com";

const paddle = async (env, method, path, body, deps = {}) => {
  const response = await (deps.fetch ?? fetch)(`${apiBase(env)}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.PADDLE_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`paddle ${response.status} ${data?.error?.code ?? ""}`.trim());
  }
  return data ?? {};
};

// MARK: - Helpers

const millis = (value) => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
};

const validUid = (value) =>
  typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null;

const messageOf = (error) => (error instanceof Error ? error.message : String(error));

const json = (body, status) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
