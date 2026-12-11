/* Server caps → 402 { error: "limit", kind }, through the real Worker. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { limitKindFor } from '../src/limits.js';
import { usageDay } from '../src/usage.js';
import { baseEnv, call, jsonResponse, primeAuth, stubFetch } from './worker.mjs';

const DAY = 86_400_000;
const today = () => usageDay(Date.now());

let stub = null;
beforeEach(async () => {
  await primeAuth();
  // Any provider call answers like Gemini does.
  stub = stubFetch(() => jsonResponse({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }));
});
afterEach(() => stub.restore());

const makePremium = (env, uid) =>
  env.USAGE_DB.sqlite
    .prepare('INSERT INTO entitlements (uid, status, period_ends_at, trial_used, updated_at) VALUES (?, ?, ?, 1, ?)')
    .run(uid, 'active', Date.now() + 20 * DAY, Date.now());

const prompt = (env, uid, task = 'essay_generation') =>
  call(env, '/', { uid, body: { prompt: 'Write.', task, responseMimeType: 'application/json' } });

describe('limitKindFor', () => {
  it("maps usage kinds to the site's allowance kinds", () => {
    assert.equal(limitKindFor('speaking_conversation'), 'conversation');
    assert.equal(limitKindFor('story_generation'), 'story');
    assert.equal(limitKindFor('story_choices'), 'story');
    assert.equal(limitKindFor('listening_transcribe'), 'transcription');
    assert.equal(limitKindFor('essay_scoring'), 'ai');
    assert.equal(limitKindFor('azure_speech_token'), 'ai');
  });
});

describe('free signed-in account: daily abuse cap', () => {
  it('runs under the cap and counts the request', async () => {
    const env = baseEnv();
    env.USAGE_DB.addUsage(today(), 'free-1', 'essay_generation', 59);
    const res = await prompt(env, 'free-1');
    assert.equal(res.status, 200);
    assert.equal(res.json.providerUsed, 'gemini');
    const row = env.USAGE_DB.usage().find((r) => r.uid === 'free-1');
    assert.equal(row.count, 60);
  });

  it('402 at the cap, with the kind of the refused request, and no provider call', async () => {
    const env = baseEnv();
    env.USAGE_DB.addUsage(today(), 'free-1', 'essay_generation', 60);
    for (const [task, kind] of [
      ['essay_generation', 'ai'],
      ['speaking_conversation', 'conversation'],
      ['story_generation', 'story'],
    ]) {
      const res = await prompt(env, 'free-1', task);
      assert.equal(res.status, 402, task);
      assert.deepEqual(res.json, { error: 'limit', kind });
      assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://site.test');
    }
    assert.equal(stub.calls.length, 0);
    // A refused request is not counted.
    assert.equal(env.USAGE_DB.usage().find((r) => r.uid === 'free-1').count, 60);
  });

  it("yesterday's requests do not count today", async () => {
    const env = baseEnv();
    env.USAGE_DB.addUsage(usageDay(Date.now() - DAY), 'free-1', 'essay_generation', 500);
    assert.equal((await prompt(env, 'free-1')).status, 200);
  });

  it('FREE_REQUESTS_PER_DAY changes the cap; LIMITS = "off" turns caps off', async () => {
    const env = baseEnv({ FREE_REQUESTS_PER_DAY: '5' });
    env.USAGE_DB.addUsage(today(), 'free-1', 'essay_generation', 5);
    assert.equal((await prompt(env, 'free-1')).status, 402);
    env.LIMITS = 'off';
    assert.equal((await prompt(env, 'free-1')).status, 200);
  });
});

describe('Premium account: hidden fair-use caps', () => {
  it('passes far over the free cap, 402 at 400 a day', async () => {
    const env = baseEnv();
    makePremium(env, 'paid-1');
    env.USAGE_DB.addUsage(today(), 'paid-1', 'essay_generation', 399);
    assert.equal((await prompt(env, 'paid-1')).status, 200);
    const res = await prompt(env, 'paid-1', 'speaking_conversation');
    assert.equal(res.status, 402);
    assert.deepEqual(res.json, { error: 'limit', kind: 'conversation' });
  });

  it('300 transcription minutes a month', async () => {
    const env = baseEnv({ AI: { run: async () => ({ text: 'hi', vtt: 'WEBVTT\n\n00:00.000 --> 00:42.500\nhi there.\n' }) } });
    makePremium(env, 'paid-1');
    const upload = () => {
      const form = new FormData();
      form.set('file', new File([new Uint8Array(1000)], 'a.mp3', { type: 'audio/mpeg' }));
      return call(env, '/api/listening/transcribe', { uid: 'paid-1', body: form });
    };

    const first = await upload();
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('X-WA-Audio-Seconds'), null, 'internal header is not sent');
    const seconds = env.USAGE_DB.usage().find((r) => r.kind === 'listening_transcribe_seconds');
    assert.equal(seconds.count, 43);

    env.USAGE_DB.addUsage(today(), 'paid-1', 'listening_transcribe_seconds', 300 * 60 - 43);
    const over = await upload();
    assert.equal(over.status, 402);
    assert.deepEqual(over.json, { error: 'limit', kind: 'transcription' });
  });

  it('transcription minutes from last month do not count', async () => {
    const env = baseEnv({ AI: { run: async () => ({ text: 'hi', vtt: 'WEBVTT\n\n00:00.000 --> 00:02.000\nhi.\n' }) } });
    makePremium(env, 'paid-1');
    env.USAGE_DB.addUsage(usageDay(Date.now() - 40 * DAY), 'paid-1', 'listening_transcribe_seconds', 999_999);
    const form = new FormData();
    form.set('file', new File([new Uint8Array(10)], 'a.mp3'));
    assert.equal((await call(env, '/api/listening/transcribe', { uid: 'paid-1', body: form })).status, 200);
  });

  it('60 pronunciation (Azure token) requests a month', async () => {
    const env = baseEnv({ AZURE_SPEECH_KEY: 'k', AZURE_SPEECH_REGION: 'westeurope' });
    makePremium(env, 'paid-1');
    stub.restore();
    stub = stubFetch(() => new Response('azure-token'));
    env.USAGE_DB.addUsage(today(), 'paid-1', 'azure_speech_token', 59);
    assert.equal((await call(env, '/api/speech/azure-token', { uid: 'paid-1', body: {} })).status, 200);
    const res = await call(env, '/api/speech/azure-token', { uid: 'paid-1', body: {} });
    assert.equal(res.status, 402);
    assert.deepEqual(res.json, { error: 'limit', kind: 'ai' });
  });
});

describe('never capped', () => {
  it('a request without a sign-in (iOS today), however many there were', async () => {
    const env = baseEnv();
    env.USAGE_DB.addUsage(today(), '-', 'essay_generation', 100_000);
    const res = await call(env, '/', { body: { prompt: 'Hi', task: 'essay_generation' }, origin: null });
    assert.equal(res.status, 200);
  });

  it('when D1 fails, the request still runs', async () => {
    const env = baseEnv();
    env.USAGE_DB = {
      prepare: () => {
        throw new Error('D1 down');
      },
    };
    const res = await prompt(env, 'free-1');
    assert.equal(res.status, 200);
  });
});
