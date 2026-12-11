/* Paddle billing: webhook signature, subscription states, trial once,
   checkout / portal / status, all through the real Worker. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { applyEvent, statusFor, verifyPaddleSignature } from '../src/billing.js';
import { isPremium } from '../src/entitlements.js';
import { WEBHOOK_SECRET, fakeD1, paddleEvent, paddleSignature, paddleSubscription } from './helpers.mjs';
import { baseEnv, call, jsonResponse, primeAuth, stubFetch } from './worker.mjs';

const iso = (ms) => new Date(ms).toISOString();
const DAY = 86_400_000;

let stub = null;
beforeEach(primeAuth);
afterEach(() => {
  stub?.restore();
  stub = null;
});

/** Sends a signed webhook through the Worker, as Paddle would (no Origin, no token). */
const sendWebhook = async (env, event, { tsSeconds = Math.floor(Date.now() / 1000), secret } = {}) => {
  const raw = JSON.stringify(event);
  return call(env, '/api/billing/webhook', {
    body: raw,
    origin: null,
    headers: { 'Paddle-Signature': await paddleSignature(raw, tsSeconds, secret), 'Content-Type': 'application/json' },
  });
};

describe('verifyPaddleSignature', () => {
  const body = '{"event_type":"subscription.created"}';
  const now = 1_800_000_000_000;
  const ts = now / 1000;

  it('accepts a good signature', async () => {
    assert.equal(await verifyPaddleSignature(body, await paddleSignature(body, ts), WEBHOOK_SECRET, now), true);
  });

  it('rejects a changed body', async () => {
    const header = await paddleSignature(body, ts);
    assert.equal(await verifyPaddleSignature(`${body} `, header, WEBHOOK_SECRET, now), false);
  });

  it('rejects another secret', async () => {
    const header = await paddleSignature(body, ts, 'pdl_ntfset_other');
    assert.equal(await verifyPaddleSignature(body, header, WEBHOOK_SECRET, now), false);
  });

  it('rejects a stale or future timestamp (over 5 minutes)', async () => {
    const stale = await paddleSignature(body, ts - 301);
    const future = await paddleSignature(body, ts + 301);
    assert.equal(await verifyPaddleSignature(body, stale, WEBHOOK_SECRET, now), false);
    assert.equal(await verifyPaddleSignature(body, future, WEBHOOK_SECRET, now), false);
    const recent = await paddleSignature(body, ts - 290);
    assert.equal(await verifyPaddleSignature(body, recent, WEBHOOK_SECRET, now), true);
  });

  it('accepts any one of several h1 values (secret rotation)', async () => {
    const good = (await paddleSignature(body, ts)).split(';')[1];
    const header = `ts=${ts};h1=${'0'.repeat(64)};${good}`;
    assert.equal(await verifyPaddleSignature(body, header, WEBHOOK_SECRET, now), true);
  });

  it('rejects malformed headers and a missing secret', async () => {
    for (const header of [null, '', 'ts=abc;h1=00', `ts=${ts}`, 'h1=00', `ts=${ts};h1=short`]) {
      assert.equal(await verifyPaddleSignature(body, header, WEBHOOK_SECRET, now), false, String(header));
    }
    assert.equal(await verifyPaddleSignature(body, await paddleSignature(body, ts), '', now), false);
  });
});

describe('webhook route', () => {
  it('is reachable server to server even with sign-in required and an origin list', async () => {
    const env = baseEnv({ AUTH_MODE: 'required' });
    const event = paddleEvent('subscription.created', paddleSubscription(), iso(Date.now()));
    const res = await sendWebhook(env, event);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { received: true });
    assert.equal(env.USAGE_DB.entitlement('user-1').status, 'trialing');
  });

  it('refuses a bad or stale signature and writes nothing', async () => {
    const env = baseEnv();
    const event = paddleEvent('subscription.created', paddleSubscription(), iso(Date.now()));
    assert.equal((await sendWebhook(env, event, { secret: 'pdl_ntfset_wrong' })).status, 401);
    assert.equal((await sendWebhook(env, event, { tsSeconds: Math.floor(Date.now() / 1000) - 600 })).status, 401);
    assert.equal(env.USAGE_DB.entitlement('user-1'), null);
  });
});

describe('subscription states', () => {
  const t0 = Date.UTC(2026, 11, 11, 10);
  const periodEnd = t0 + 30 * DAY;
  const db = () => fakeD1();
  const ev = (type, sub, at) => paddleEvent(type, paddleSubscription(sub), iso(at));

  it('trial → active → past_due → active → cancel scheduled → canceled', async () => {
    const d = db();
    await applyEvent(d, ev('subscription.created', { status: 'trialing', periodEnd: iso(periodEnd) }, t0), t0);
    let row = d.entitlement('user-1');
    assert.equal(row.status, 'trialing');
    assert.equal(row.trial_used, 1);
    assert.equal(row.trial_ends_at, periodEnd);
    assert.equal(row.plan, 'monthly');
    assert.equal(row.paddle_customer_id, 'ctm_01');
    assert.equal(row.paddle_subscription_id, 'sub_01');
    assert.equal(await isPremium({ USAGE_DB: d }, 'user-1', t0 + DAY), true);

    const renewEnd = periodEnd + 30 * DAY;
    const active = { status: 'active', periodStart: iso(periodEnd), periodEnd: iso(renewEnd) };
    await applyEvent(d, ev('subscription.activated', active, periodEnd + 1000), periodEnd);
    row = d.entitlement('user-1');
    assert.equal(row.status, 'active');
    assert.equal(row.trial_ends_at, null);
    assert.equal(row.period_ends_at, renewEnd);

    const failedAt = renewEnd + 60_000;
    await applyEvent(d, ev('subscription.past_due', { ...active, status: 'past_due' }, failedAt), failedAt);
    row = d.entitlement('user-1');
    assert.equal(row.status, 'past_due');
    assert.equal(row.past_due_since, failedAt);
    assert.equal(await isPremium({ USAGE_DB: d }, 'user-1', failedAt + 2 * DAY), true, 'grace');
    assert.equal(await isPremium({ USAGE_DB: d }, 'user-1', failedAt + 3 * DAY + 1), false, 'after grace');

    // A second past_due update keeps the first failure time.
    await applyEvent(d, ev('subscription.updated', { ...active, status: 'past_due' }, failedAt + DAY), failedAt + DAY);
    assert.equal(d.entitlement('user-1').past_due_since, failedAt);

    const paidAt = failedAt + 2 * DAY;
    const next = { status: 'active', periodStart: iso(renewEnd), periodEnd: iso(renewEnd + 30 * DAY) };
    await applyEvent(d, ev('subscription.updated', next, paidAt), paidAt);
    row = d.entitlement('user-1');
    assert.equal(row.status, 'active');
    assert.equal(row.past_due_since, null);

    await applyEvent(d, ev('subscription.updated', { ...next, scheduledCancel: true }, paidAt + DAY), paidAt + DAY);
    row = d.entitlement('user-1');
    assert.equal(row.cancel_at_period_end, 1);
    assert.equal(await isPremium({ USAGE_DB: d }, 'user-1', paidAt + 2 * DAY), true, 'until period end');
    assert.deepEqual(
      { ...statusFor(row, paidAt + 2 * DAY) },
      {
        premium: true,
        status: 'active',
        plan: 'monthly',
        trialEndsAt: null,
        renewsAt: renewEnd + 30 * DAY,
        cancelAtPeriodEnd: true,
        trialAvailable: false,
      },
    );

    const endedAt = renewEnd + 30 * DAY;
    await applyEvent(d, ev('subscription.canceled', { status: 'canceled', periodEnd: null }, endedAt), endedAt);
    row = d.entitlement('user-1');
    assert.equal(row.status, 'canceled');
    assert.equal(await isPremium({ USAGE_DB: d }, 'user-1', endedAt + 1), false);
    assert.equal(row.trial_used, 1);
  });

  it('ignores an event older than the one already applied', async () => {
    const d = db();
    await applyEvent(d, ev('subscription.activated', { status: 'active' }, t0 + 2000), t0);
    const result = await applyEvent(d, ev('subscription.created', { status: 'trialing' }, t0 + 1000), t0);
    assert.equal(result, 'stale');
    assert.equal(d.entitlement('user-1').status, 'active');
  });

  it("an old subscription's late cancel does not end a new running one", async () => {
    const d = db();
    await applyEvent(d, ev('subscription.created', { id: 'sub_new', status: 'active' }, t0 + 5000), t0);
    await applyEvent(d, ev('subscription.canceled', { id: 'sub_old', status: 'canceled', periodEnd: null }, t0 + 6000), t0);
    const row = d.entitlement('user-1');
    assert.equal(row.status, 'active');
    assert.equal(row.paddle_subscription_id, 'sub_new');
  });

  it('a new subscription replaces a canceled one', async () => {
    const d = db();
    await applyEvent(d, ev('subscription.canceled', { id: 'sub_old', status: 'canceled', periodEnd: null }, t0), t0);
    await applyEvent(d, ev('subscription.created', { id: 'sub_new', status: 'active' }, t0 + 1000), t0);
    assert.equal(d.entitlement('user-1').paddle_subscription_id, 'sub_new');
    assert.equal(d.entitlement('user-1').status, 'active');
  });

  it('refuses a second free month for the same account', async () => {
    const d = db();
    await applyEvent(d, ev('subscription.created', { id: 'sub_1', status: 'trialing' }, t0), t0);
    await applyEvent(d, ev('subscription.canceled', { id: 'sub_1', status: 'canceled', periodEnd: null }, t0 + 1000), t0);
    const result = await applyEvent(d, ev('subscription.created', { id: 'sub_2', status: 'trialing' }, t0 + 2000), t0);
    assert.equal(result, 'refused');
    assert.equal(d.entitlement('user-1').status, 'canceled');
    assert.equal(await isPremium({ USAGE_DB: d }, 'user-1', t0 + 3000), false);
  });

  it('finds the account by subscription id when custom data is missing', async () => {
    const d = db();
    await applyEvent(d, ev('subscription.created', { status: 'trialing' }, t0), t0);
    const result = await applyEvent(d, ev('subscription.activated', { status: 'active', uid: null }, t0 + 1000), t0);
    assert.equal(result, 'applied');
    assert.equal(d.entitlement('user-1').status, 'active');
  });

  it('acknowledges a subscription it cannot match, without writing', async () => {
    const d = db();
    const result = await applyEvent(d, ev('subscription.created', { uid: null }, t0), t0);
    assert.equal(result, 'unmatched');
    assert.equal(d.sqlite.prepare('SELECT COUNT(*) AS n FROM entitlements').get().n, 0);
  });

  it('transaction.completed links the Paddle customer without giving Premium', async () => {
    const d = db();
    const txn = { id: 'txn_1', custom_data: { uid: 'user-1' }, customer_id: 'ctm_9', subscription_id: 'sub_9' };
    await applyEvent(d, paddleEvent('transaction.completed', txn, iso(t0)), t0);
    const row = d.entitlement('user-1');
    assert.equal(row.paddle_customer_id, 'ctm_9');
    assert.equal(row.paddle_subscription_id, 'sub_9');
    assert.equal(row.status, 'none');
    assert.equal(row.trial_used, 0);
    assert.equal(await isPremium({ USAGE_DB: d }, 'user-1', t0), false);
    // …so a subscription event without custom data still finds the account.
    await applyEvent(d, ev('subscription.created', { id: 'sub_9', uid: null, status: 'trialing' }, t0 + 1), t0);
    assert.equal(d.entitlement('user-1').status, 'trialing');
  });

  it('yearly plans are stored as yearly', async () => {
    const d = db();
    await applyEvent(d, ev('subscription.created', { status: 'active', interval: 'year' }, t0), t0);
    assert.equal(d.entitlement('user-1').plan, 'yearly');
  });
});

describe('POST /api/billing/checkout', () => {
  const paddleOk = () =>
    stubFetch((url) => {
      if (url.endsWith('/transactions')) return jsonResponse({ data: { id: 'txn_01abc', status: 'ready' } }, 201);
      return jsonResponse({ error: { code: 'not_found' } }, 404);
    });

  it('needs a sign-in', async () => {
    const res = await call(baseEnv(), '/api/billing/checkout', { body: { plan: 'monthly' } });
    assert.equal(res.status, 401);
  });

  it('rejects an unknown plan', async () => {
    const res = await call(baseEnv(), '/api/billing/checkout', { body: { plan: 'weekly' }, uid: 'user-1' });
    assert.equal(res.status, 400);
  });

  it('first time: the trial price, with the uid from the token (never the body)', async () => {
    stub = paddleOk();
    const env = baseEnv();
    const res = await call(env, '/api/billing/checkout', {
      body: { plan: 'yearly', uid: 'attacker' },
      uid: 'user-1',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { transactionId: 'txn_01abc' });
    assert.equal(stub.calls.length, 1);
    const [{ url, init, body }] = stub.calls;
    assert.equal(url, 'https://sandbox-api.paddle.com/transactions');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer pdl_sdbx_apikey_test');
    assert.deepEqual(body, { items: [{ price_id: 'pri_yearly_trial', quantity: 1 }], custom_data: { uid: 'user-1' } });
    // Checkout is not an AI request: not counted.
    assert.deepEqual(env.USAGE_DB.usage(), []);
  });

  it('after any subscription: the price without a trial, for the known customer', async () => {
    stub = paddleOk();
    const env = baseEnv();
    const t = Date.now() - 60 * DAY;
    await applyEvent(env.USAGE_DB, paddleEvent('subscription.created', paddleSubscription({ status: 'trialing' }), iso(t)), t);
    await applyEvent(
      env.USAGE_DB,
      paddleEvent('subscription.canceled', paddleSubscription({ status: 'canceled', periodEnd: null }), iso(t + DAY)),
      t,
    );
    const res = await call(env, '/api/billing/checkout', { body: { plan: 'monthly' }, uid: 'user-1' });
    assert.equal(res.status, 200);
    assert.deepEqual(stub.calls[0].body, {
      items: [{ price_id: 'pri_monthly', quantity: 1 }],
      custom_data: { uid: 'user-1' },
      customer_id: 'ctm_01',
    });
  });

  it('refuses while Premium runs', async () => {
    stub = paddleOk();
    const env = baseEnv();
    const t = Date.now();
    await applyEvent(
      env.USAGE_DB,
      paddleEvent('subscription.created', paddleSubscription({ status: 'active', periodEnd: iso(t + 10 * DAY) }), iso(t)),
      t,
    );
    const res = await call(env, '/api/billing/checkout', { body: { plan: 'monthly' }, uid: 'user-1' });
    assert.equal(res.status, 409);
    assert.equal(stub.calls.length, 0);
  });

  it('503 when the prices are not set, 502 when Paddle fails', async () => {
    const missing = await call(baseEnv({ PADDLE_PRICE_MONTHLY_TRIAL: '' }), '/api/billing/checkout', {
      body: { plan: 'monthly' },
      uid: 'user-1',
    });
    assert.equal(missing.status, 503);
    stub = stubFetch(() => jsonResponse({ error: { code: 'forbidden' } }, 403));
    const failed = await call(baseEnv(), '/api/billing/checkout', { body: { plan: 'monthly' }, uid: 'user-1' });
    assert.equal(failed.status, 502);
  });

  it('uses the live API only with PADDLE_ENV = "production"', async () => {
    stub = paddleOk();
    await call(baseEnv({ PADDLE_ENV: 'production' }), '/api/billing/checkout', { body: { plan: 'monthly' }, uid: 'user-1' });
    assert.equal(stub.calls[0].url, 'https://api.paddle.com/transactions');
  });
});

describe('POST /api/billing/portal', () => {
  it('404 without a Paddle customer', async () => {
    const res = await call(baseEnv(), '/api/billing/portal', { body: {}, uid: 'user-1' });
    assert.equal(res.status, 404);
  });

  it("returns the portal link for the account's own customer and subscription", async () => {
    stub = stubFetch(() =>
      jsonResponse({ data: { urls: { general: { overview: 'https://sandbox-customer-portal.paddle.com/cpl_1' } } } }, 201),
    );
    const env = baseEnv();
    const t = Date.now();
    await applyEvent(env.USAGE_DB, paddleEvent('subscription.created', paddleSubscription({ status: 'active' }), iso(t)), t);
    const res = await call(env, '/api/billing/portal', { body: { customerId: 'ctm_someone_else' }, uid: 'user-1' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { url: 'https://sandbox-customer-portal.paddle.com/cpl_1' });
    assert.equal(stub.calls[0].url, 'https://sandbox-api.paddle.com/customers/ctm_01/portal-sessions');
    assert.deepEqual(stub.calls[0].body, { subscription_ids: ['sub_01'] });
  });
});

describe('GET /api/billing/status', () => {
  it('needs a sign-in', async () => {
    assert.equal((await call(baseEnv(), '/api/billing/status', { method: 'GET' })).status, 401);
  });

  it('a new account: free, trial available', async () => {
    const res = await call(baseEnv(), '/api/billing/status', { method: 'GET', uid: 'user-1' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, {
      premium: false,
      status: 'none',
      plan: null,
      trialEndsAt: null,
      renewsAt: null,
      cancelAtPeriodEnd: false,
      trialAvailable: true,
    });
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://site.test');
  });

  it('during the free month', async () => {
    const env = baseEnv();
    const t = Date.now();
    const end = t + 30 * DAY;
    await applyEvent(
      env.USAGE_DB,
      paddleEvent('subscription.trialing', paddleSubscription({ periodStart: iso(t), periodEnd: iso(end) }), iso(t)),
      t,
    );
    const res = await call(env, '/api/billing/status', { method: 'GET', uid: 'user-1' });
    assert.deepEqual(res.json, {
      premium: true,
      status: 'trialing',
      plan: 'monthly',
      trialEndsAt: end,
      renewsAt: end,
      cancelAtPeriodEnd: false,
      trialAvailable: false,
    });
  });

  it('the browser may send GET with the token (preflight)', async () => {
    const res = await call(baseEnv(), '/api/billing/status', {
      method: 'OPTIONS',
      headers: { 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization' },
    });
    assert.equal(res.status, 204);
    assert.match(res.headers.get('Access-Control-Allow-Methods'), /GET/);
    assert.match(res.headers.get('Access-Control-Allow-Headers'), /Authorization/);
  });
});
