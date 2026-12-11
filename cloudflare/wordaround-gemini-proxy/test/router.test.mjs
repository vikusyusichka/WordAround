/* Which model chain a request gets: paid Premium → Claude Haiku first, the
   free chain behind it; everyone else → exactly the free chain. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Anthropic from '@anthropic-ai/sdk';

import { __resetCooldowns, chainForRequest, chainForTask, routeAIRequest } from '../src/router/router.js';
import { __setAnthropicClientFactory, claudeEffortFor } from '../src/router/providers.js';
import { baseEnv, call, jsonResponse, primeAuth, stubFetch } from './worker.mjs';

const DAY = 86_400_000;

/** A fake Anthropic client: records each create() and answers with `reply(params)`. */
const fakeClaude = (reply) => {
  const calls = [];
  const restore = __setAnthropicClientFactory((env) => ({
    messages: {
      create: async (params) => {
        calls.push({ params, apiKey: env.ANTHROPIC_API_KEY });
        return reply(params);
      },
    },
  }));
  return { calls, restore };
};

const message = (text, stop_reason = 'end_turn') => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-5-5',
  stop_reason,
  content: [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text }],
});

const geminiReplies = (text) => stubFetch(() => jsonResponse({ candidates: [{ content: { parts: [{ text }] } }] }));

const env = (overrides = {}) => ({ ANTHROPIC_API_KEY: 'sk-ant-test', GEMINI_API_KEY: 'g', ...overrides });
const req = (task, responseFormat = 'text') => ({ task, prompt: 'Do it.', responseFormat, temperature: 0.4, maxTokens: 2048, meta: {} });

let claude = null;
let gemini = null;
beforeEach(() => __resetCooldowns());
afterEach(() => {
  claude?.restore();
  gemini?.restore();
  claude = null;
  gemini = null;
});

describe('chainForRequest', () => {
  it('Premium: Claude in front of the free chain', () => {
    assert.deepEqual(chainForRequest('story_generation', {}, { premium: true }), ['claude', ...chainForTask('story_generation')]);
    assert.deepEqual(chainForRequest('speaking_conversation', {}, { premium: true }), ['claude', 'groq', 'cerebras', 'gemini']);
  });

  it('not Premium, or PREMIUM_MODEL = "off": exactly the free chain', () => {
    assert.deepEqual(chainForRequest('essay_generation', {}, {}), chainForTask('essay_generation'));
    assert.deepEqual(chainForRequest('essay_generation', {}, { premium: false }), chainForTask('essay_generation'));
    assert.deepEqual(
      chainForRequest('essay_generation', { PREMIUM_MODEL: 'off' }, { premium: true }),
      chainForTask('essay_generation'),
    );
  });
});

describe('claudeEffortFor', () => {
  it('low for quick tasks, medium for stories and quizzes, low otherwise', () => {
    for (const task of ['essay_generation', 'essay_hints', 'essay_scoring', 'my_texts_generation', 'reading_from_set', 'speed_reading', 'speaking_conversation']) {
      assert.equal(claudeEffortFor(task), 'low', task);
    }
    for (const task of ['story_generation', 'story_choices', 'grammar_quiz_generation']) {
      assert.equal(claudeEffortFor(task), 'medium', task);
    }
    assert.equal(claudeEffortFor('analysis_default'), 'low');
  });
});

describe('routeAIRequest with Premium', () => {
  it('asks Claude Haiku 5.5 with the task effort, no temperature', async () => {
    claude = fakeClaude(() => message('A story.'));
    gemini = geminiReplies('should not be used');
    const result = await routeAIRequest(req('story_generation'), env(), { premium: true });
    assert.equal(result.providerUsed, 'claude');
    assert.equal(result.fallbackUsed, false);
    assert.equal(result.text, 'A story.');
    assert.equal(gemini.calls.length, 0);
    const [{ params, apiKey }] = claude.calls;
    assert.equal(apiKey, 'sk-ant-test');
    assert.equal(params.model, 'claude-haiku-5-5');
    assert.deepEqual(params.output_config, { effort: 'medium' });
    assert.equal(params.temperature, undefined);
    assert.equal(params.thinking, undefined);
    assert.ok(params.max_tokens >= 16000);
    assert.deepEqual(params.messages, [{ role: 'user', content: 'Do it.' }]);
    assert.equal(params.system, undefined);
  });

  it('JSON tasks: asks for bare JSON and returns raw JSON text', async () => {
    claude = fakeClaude(() => message('```json\n{"questions": [ {"q": "1"} ]}\n```'));
    const result = await routeAIRequest(req('grammar_quiz_generation', 'json'), env(), { premium: true });
    assert.equal(result.providerUsed, 'claude');
    assert.equal(result.text, '{"questions":[{"q":"1"}]}');
    assert.match(claude.calls[0].params.system, /JSON/);
  });

  it('falls back to the free chain on an API error', async () => {
    claude = fakeClaude(() => {
      throw new Anthropic.InternalServerError(500, { type: 'error' }, 'boom', new Headers());
    });
    gemini = geminiReplies('From Gemini.');
    const result = await routeAIRequest(req('essay_scoring'), env(), { premium: true });
    assert.equal(result.providerUsed, 'gemini');
    assert.deepEqual(result.attempts[0], { provider: 'claude', status: 'error', reason: 'server_error', code: 500 });
  });

  it('falls back on a refusal, a cut-off answer, a network error or invalid JSON', async () => {
    const failures = [
      () => message('', 'refusal'),
      () => message('half an ans', 'max_tokens'),
      () => {
        throw new Anthropic.APIConnectionError({ message: 'offline' });
      },
      () => message('not json at all'),
    ];
    for (const fail of failures) {
      claude = fakeClaude(fail);
      gemini = geminiReplies('{"ok":true}');
      const result = await routeAIRequest(req('essay_generation', 'json'), env(), { premium: true });
      assert.equal(result.providerUsed, 'gemini');
      assert.equal(result.text, '{"ok":true}');
      claude.restore();
      gemini.restore();
    }
    claude = null;
    gemini = null;
  });

  it('a rate-limited Claude is skipped for the cooldown', async () => {
    claude = fakeClaude(() => {
      throw new Anthropic.RateLimitError(429, { type: 'error' }, 'slow down', new Headers());
    });
    gemini = geminiReplies('ok');
    await routeAIRequest(req('essay_hints'), env(), { premium: true });
    const second = await routeAIRequest(req('essay_hints'), env(), { premium: true });
    assert.equal(claude.calls.length, 1);
    assert.deepEqual(second.attempts[0], { provider: 'claude', skipped: 'cooldown' });
  });

  it('without ANTHROPIC_API_KEY Claude is skipped', async () => {
    claude = fakeClaude(() => message('x'));
    gemini = geminiReplies('ok');
    const result = await routeAIRequest(req('essay_hints'), env({ ANTHROPIC_API_KEY: '' }), { premium: true });
    assert.equal(result.providerUsed, 'gemini');
    assert.equal(claude.calls.length, 0);
  });

  it('not Premium: Claude is never asked', async () => {
    claude = fakeClaude(() => message('x'));
    gemini = geminiReplies('ok');
    const result = await routeAIRequest(req('story_generation'), env(), {});
    assert.equal(result.providerUsed, 'gemini');
    assert.equal(claude.calls.length, 0);
  });
});

describe('POST / through the Worker', () => {
  beforeEach(primeAuth);

  const premiumEnv = () => {
    const e = baseEnv({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    e.USAGE_DB.sqlite
      .prepare('INSERT INTO entitlements (uid, status, period_ends_at, trial_used, updated_at) VALUES (?, ?, ?, 1, ?)')
      .run('paid-1', 'trialing', Date.now() + 10 * DAY, Date.now());
    return e;
  };
  const body = { prompt: 'Questions please.', task: 'grammar_quiz_generation', responseMimeType: 'application/json' };

  it('a Premium account gets Claude, in the same { text, providerUsed, fallbackUsed } envelope', async () => {
    claude = fakeClaude(() => message('{"questions":[{"q":"1"}]}'));
    gemini = geminiReplies('{"questions":[{"q":"g"}]}');
    const res = await call(premiumEnv(), '/', { uid: 'paid-1', body });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json, { text: '{"questions":[{"q":"1"}]}', providerUsed: 'claude', fallbackUsed: false });
  });

  it('a free account, a request without a token (iOS) and an ended subscription get the free chain', async () => {
    claude = fakeClaude(() => message('{"questions":[{"q":"1"}]}'));
    gemini = geminiReplies('{"questions":[{"q":"g"}]}');
    const e = premiumEnv();
    e.USAGE_DB.sqlite
      .prepare('INSERT INTO entitlements (uid, status, period_ends_at, trial_used, updated_at) VALUES (?, ?, ?, 1, ?)')
      .run('ended-1', 'active', Date.now() - 2 * DAY, Date.now() - 40 * DAY);
    for (const options of [{ uid: 'free-1' }, { origin: null }, { uid: 'ended-1' }]) {
      const res = await call(e, '/', { ...options, body });
      assert.equal(res.status, 200);
      assert.equal(res.json.providerUsed, 'gemini', JSON.stringify(options));
    }
    assert.equal(claude.calls.length, 0);
  });
});
