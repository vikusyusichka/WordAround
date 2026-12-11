/* Shared test helpers: a D1 stand-in running the real schema files on Node's
   built-in SQLite (what D1 is), real RS256 Firebase-style tokens signed with a
   throwaway key, and Paddle webhook signing. */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const schema = (name) => readFileSync(new URL(`../schema/${name}`, import.meta.url), 'utf8');

/** In-memory SQLite with the D1 calls the Worker makes: prepare().bind().run()/first()/all(). */
export const fakeD1 = () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(schema('usage.sql'));
  sqlite.exec(schema('entitlements.sql'));
  const statement = (sql, args) => ({
    run: async () => {
      const result = sqlite.prepare(sql).run(...args);
      return { meta: { changes: Number(result.changes) } };
    },
    first: async () => {
      const row = sqlite.prepare(sql).get(...args);
      return row ? { ...row } : null;
    },
    all: async () => ({ results: sqlite.prepare(sql).all(...args).map((r) => ({ ...r })) }),
  });
  return {
    sqlite,
    prepare: (sql) => ({ ...statement(sql, []), bind: (...args) => statement(sql, args) }),
    entitlement: (uid) => {
      const row = sqlite.prepare('SELECT * FROM entitlements WHERE uid = ?').get(uid);
      return row ? { ...row } : null;
    },
    usage: () =>
      sqlite.prepare('SELECT day, uid, kind, count FROM ai_usage ORDER BY day, uid, kind').all().map((r) => ({ ...r })),
    addUsage: (day, uid, kind, count) =>
      sqlite
        .prepare(
          'INSERT INTO ai_usage (day, uid, kind, count) VALUES (?, ?, ?, ?) ' +
            'ON CONFLICT (day, uid, kind) DO UPDATE SET count = count + excluded.count',
        )
        .run(day, uid, kind, count),
  };
};

// MARK: - Firebase tokens

export const PROJECT = 'demo-project';

const { privateKey, publicKey } = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const publicJwk = { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' };

const b64url = (bytes) =>
  Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const enc = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));

/** A valid ID token for `uid`, issued at `now`. */
export const signToken = async (uid, now) => {
  const nowSec = Math.floor(now / 1000);
  const header = enc({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
  const payload = enc({
    iss: `https://securetoken.google.com/${PROJECT}`,
    aud: PROJECT,
    sub: uid,
    iat: nowSec - 60,
    exp: nowSec + 3600,
  });
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
};

export const authDeps = (now) => ({
  now: () => now,
  fetchJwks: async () => ({ jwks: { keys: [publicJwk] }, maxAgeSeconds: 3600 }),
});

// MARK: - Paddle

export const WEBHOOK_SECRET = 'pdl_ntfset_test_secret';

/** `Paddle-Signature` header for `rawBody`, signed at `tsSeconds` with `secret`. */
export const paddleSignature = async (rawBody, tsSeconds, secret = WEBHOOK_SECRET) => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${tsSeconds}:${rawBody}`));
  const hex = Buffer.from(mac).toString('hex');
  return `ts=${tsSeconds};h1=${hex}`;
};

/** A Paddle subscription entity, as webhooks send it. */
export const paddleSubscription = ({
  id = 'sub_01',
  status = 'trialing',
  uid = 'user-1',
  customerId = 'ctm_01',
  interval = 'month',
  periodStart = '2026-12-11T10:00:00Z',
  periodEnd = '2027-01-10T10:00:00Z',
  trialEnd = status === 'trialing' ? periodEnd : null,
  scheduledCancel = false,
} = {}) => ({
  id,
  status,
  customer_id: customerId,
  custom_data: uid ? { uid } : null,
  billing_cycle: { interval, frequency: 1 },
  current_billing_period: periodEnd ? { starts_at: periodStart, ends_at: periodEnd } : null,
  scheduled_change: scheduledCancel ? { action: 'cancel', effective_at: periodEnd } : null,
  items: [
    {
      price: { id: 'pri_x', billing_cycle: { interval, frequency: 1 } },
      trial_dates: trialEnd ? { starts_at: periodStart, ends_at: trialEnd } : null,
    },
  ],
});

export const paddleEvent = (eventType, data, occurredAt) => ({
  event_id: `evt_${Math.random().toString(36).slice(2)}`,
  event_type: eventType,
  occurred_at: occurredAt,
  notification_id: 'ntf_1',
  data,
});
