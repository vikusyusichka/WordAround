/* isPremium: which stored states give Premium at a given moment. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { PAST_DUE_GRACE_MS, PERIOD_LEEWAY_MS, isPremium, isPremiumRow } from '../src/entitlements.js';
import { fakeD1 } from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 11, 12);
const DAY = 86_400_000;
const row = (fields) => ({ uid: 'u', trial_used: 1, updated_at: NOW - DAY, ...fields });

describe('isPremiumRow', () => {
  it('trialing and active within the period', () => {
    assert.equal(isPremiumRow(row({ status: 'trialing', period_ends_at: NOW + DAY }), NOW), true);
    assert.equal(isPremiumRow(row({ status: 'active', period_ends_at: NOW + DAY }), NOW), true);
  });

  it('not once the period has ended (after a short renewal leeway)', () => {
    const ended = row({ status: 'active', period_ends_at: NOW - PERIOD_LEEWAY_MS - 1 });
    assert.equal(isPremiumRow(ended, NOW), false);
    const justRenewing = row({ status: 'active', period_ends_at: NOW - PERIOD_LEEWAY_MS + 60_000 });
    assert.equal(isPremiumRow(justRenewing, NOW), true);
  });

  it('past_due for 3 days from the first failed payment', () => {
    const since = NOW - DAY;
    assert.equal(isPremiumRow(row({ status: 'past_due', past_due_since: since, period_ends_at: NOW - DAY }), NOW), true);
    assert.equal(isPremiumRow(row({ status: 'past_due', past_due_since: NOW - PAST_DUE_GRACE_MS - 1 }), NOW), false);
  });

  it('never for canceled, paused, none or no row', () => {
    for (const status of ['canceled', 'paused', 'none']) {
      assert.equal(isPremiumRow(row({ status, period_ends_at: NOW + DAY }), NOW), false, status);
    }
    assert.equal(isPremiumRow(null, NOW), false);
  });
});

describe('isPremium(env, uid)', () => {
  it('reads the account from D1', async () => {
    const db = fakeD1();
    db.sqlite
      .prepare('INSERT INTO entitlements (uid, status, period_ends_at, trial_used, updated_at) VALUES (?, ?, ?, 1, ?)')
      .run('paid', 'active', NOW + DAY, NOW);
    assert.equal(await isPremium({ USAGE_DB: db }, 'paid', NOW), true);
    assert.equal(await isPremium({ USAGE_DB: db }, 'someone-else', NOW), false);
    assert.equal(await isPremium({ USAGE_DB: db }, null, NOW), false);
    assert.equal(await isPremium({}, 'paid', NOW), false);
  });
});
