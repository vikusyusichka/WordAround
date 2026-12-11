/* The deployed Worker (src/index.js default export) driven like Cloudflare
   would, with the real wall clock. Google's keys are primed once with the
   throwaway test key, so tokens from helpers.signToken verify. */
import worker from '../src/index.js';
import { __resetJwksCache, __resetRateLimit, verifyFirebaseIdToken } from '../src/auth.js';
import { PROJECT, WEBHOOK_SECRET, authDeps, fakeD1, signToken } from './helpers.mjs';

export const primeAuth = async () => {
  __resetJwksCache();
  __resetRateLimit();
  const now = Date.now();
  await verifyFirebaseIdToken(await signToken('primer', now), PROJECT, authDeps(now));
};

export const baseEnv = (overrides = {}) => ({
  USAGE_DB: fakeD1(),
  FIREBASE_PROJECT_ID: PROJECT,
  AUTH_MODE: 'optional',
  ALLOWED_ORIGINS: 'https://site.test',
  RATE_LIMIT_PER_MINUTE: '1000',
  PADDLE_ENV: 'sandbox',
  PADDLE_API_KEY: 'pdl_sdbx_apikey_test',
  PADDLE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  PADDLE_PRICE_MONTHLY: 'pri_monthly',
  PADDLE_PRICE_MONTHLY_TRIAL: 'pri_monthly_trial',
  PADDLE_PRICE_YEARLY: 'pri_yearly',
  PADDLE_PRICE_YEARLY_TRIAL: 'pri_yearly_trial',
  GEMINI_API_KEY: 'gemini-test',
  ...overrides,
});

/** Calls the Worker; `uid` adds a valid token, `origin` defaults to the site. */
export const call = async (env, path, { method = 'POST', body, uid, origin = 'https://site.test', headers = {} } = {}) => {
  const h = new Headers(headers);
  if (origin) h.set('Origin', origin);
  if (uid) h.set('Authorization', `Bearer ${await signToken(uid, Date.now())}`);
  let payload = body;
  if (body !== undefined && typeof body !== 'string' && !(body instanceof FormData)) {
    h.set('Content-Type', 'application/json');
    payload = JSON.stringify(body);
  }
  const waits = [];
  const response = await worker.fetch(
    new Request(`https://worker.test${path}`, { method, headers: h, body: payload }),
    env,
    { waitUntil: (p) => waits.push(p) },
  );
  await Promise.all(waits);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: response.status, headers: response.headers, json, text };
};

/** Replaces global fetch for one test; `handler(url, init)` returns a Response. Returns the calls and a restore. */
export const stubFetch = (handler) => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    return handler(url, init);
  };
  return { calls, restore: () => (globalThis.fetch = original) };
};

export const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
