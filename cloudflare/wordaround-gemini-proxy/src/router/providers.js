/**
 * Provider adapters for the AI Provider Router.
 *
 * Each adapter exposes:
 *   - name:            stable provider id used by the priority matrix
 *   - isConfigured(env): true when the provider's secret is present
 *   - async generate(request, env): returns the raw model text, or throws
 *                                    a `ProviderError` describing the failure
 *
 * A normalized request looks like:
 *   { task, prompt, responseFormat: "text"|"json", temperature, maxTokens }
 *
 * Adapters hide every provider-specific request/response shape. They NEVER
 * expose API keys — keys come from `env` (Cloudflare Worker secrets) and are
 * only ever placed in outbound provider headers / query strings.
 */

import Anthropic from "@anthropic-ai/sdk";
import { logDebug } from "./log.js";

// Per-provider request timeout. A hung provider must fail over quickly so the
// next provider in the chain gets a chance.
const PROVIDER_TIMEOUT_MS = 25_000;

// Default models. Each can be overridden by an optional Worker var/secret of
// the same name (e.g. `GROQ_MODEL`) without touching code.
const DEFAULT_MODELS = {
  gemini: "gemini-2.5-flash", // keep the exact model the Worker already used
  groq: "llama-3.1-8b-instant",
  cerebras: "llama3.1-8b",
  cohere: "command-r-plus",
  deepseek: "deepseek-chat",
  claude: "claude-haiku-5-5", // CLAUDE_MODEL overrides; paid Premium only
};

const GEMINI_ENDPOINT = (model) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

/**
 * Error type that tells the router HOW to react to a provider failure.
 *
 *   reason   — short machine-ish string for logs/attempts ("rate_limit", ...)
 *   status   — upstream HTTP status when known (else 0)
 *   cooldown — when true, the router parks this provider for a cooldown window
 *
 * Every ProviderError is treated as "try the next provider" — adapters only
 * throw these for genuine provider-side failures (never for a bad client
 * request, which the router rejects before any provider is called).
 */
export class ProviderError extends Error {
  constructor(reason, { status = 0, cooldown = false } = {}) {
    super(reason);
    this.name = "ProviderError";
    this.reason = reason;
    this.status = status;
    this.cooldown = cooldown;
  }
}

function modelFor(provider, env) {
  const override = env?.[`${provider.toUpperCase()}_MODEL`];
  if (typeof override === "string" && override.trim().length > 0) {
    return override.trim();
  }
  return DEFAULT_MODELS[provider];
}

/**
 * Classifies an upstream HTTP status into a ProviderError. Centralised so all
 * adapters agree on what counts as "rate limited" vs "server error" vs
 * "skip this provider".
 */
function errorForStatus(status, providerName) {
  // Quota / rate limit → fail over AND cool the provider down.
  if (status === 429) {
    return new ProviderError("rate_limit", { status, cooldown: true });
  }
  // Auth / forbidden → bad or missing-scope key. Skip & cool down so we stop
  // hammering a misconfigured provider, but keep serving from the others.
  if (status === 401 || status === 403) {
    return new ProviderError("auth_error", { status, cooldown: true });
  }
  // Transient upstream failures → fail over without cooldown.
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return new ProviderError("server_error", { status });
  }
  // Anything else non-2xx (incl. 400/422 from a provider rejecting our
  // response_format) → still just skip to the next provider. Our own request
  // validation already happened upstream, so this is a provider-side quirk.
  return new ProviderError(`http_${status}`, { status });
}

async function fetchWithTimeout(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    const reason = e?.name === "AbortError" ? "timeout" : "network";
    throw new ProviderError(reason);
  } finally {
    clearTimeout(timer);
  }
}

function ensureNonEmpty(text) {
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new ProviderError("empty_response");
  }
  return text;
}

// ---------------------------------------------------------------------------
// OpenAI-compatible chat adapter (Groq, Cerebras, DeepSeek)
// ---------------------------------------------------------------------------

async function callOpenAICompatible({ providerName, baseURL, apiKey, model, request }) {
  const body = {
    model,
    messages: [{ role: "user", content: request.prompt }],
    temperature: request.temperature ?? 0.4,
    max_tokens: request.maxTokens ?? 2048,
  };
  if (request.responseFormat === "json") {
    body.response_format = { type: "json_object" };
  }

  const resp = await fetchWithTimeout(baseURL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    throw errorForStatus(resp.status, providerName);
  }

  let json;
  try {
    json = await resp.json();
  } catch {
    throw new ProviderError("non_json_response");
  }

  const text = json?.choices?.[0]?.message?.content ?? "";
  return ensureNonEmpty(text);
}

// ---------------------------------------------------------------------------
// Gemini (generativelanguage REST API)
// ---------------------------------------------------------------------------

async function callGemini(request, env) {
  const model = modelFor("gemini", env);
  const generationConfig = {
    temperature: request.temperature ?? 0.4,
    maxOutputTokens: request.maxTokens ?? 2048,
  };
  if (request.responseFormat === "json") {
    generationConfig.responseMimeType = "application/json";
  }

  const resp = await fetchWithTimeout(
    `${GEMINI_ENDPOINT(model)}?key=${encodeURIComponent(env.GEMINI_API_KEY)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: request.prompt }] }],
        generationConfig,
      }),
    }
  );

  if (!resp.ok) {
    throw errorForStatus(resp.status, "gemini");
  }

  let json;
  try {
    json = await resp.json();
  } catch {
    throw new ProviderError("non_json_response");
  }

  const text = json?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  return ensureNonEmpty(text);
}

// ---------------------------------------------------------------------------
// Cohere (v2 chat)
// ---------------------------------------------------------------------------

async function callCohere(request, env) {
  const model = modelFor("cohere", env);
  const body = {
    model,
    messages: [{ role: "user", content: request.prompt }],
    temperature: request.temperature ?? 0.4,
  };
  if (request.responseFormat === "json") {
    body.response_format = { type: "json_object" };
  }

  const resp = await fetchWithTimeout("https://api.cohere.com/v2/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.COHERE_API_KEY}`,
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    throw errorForStatus(resp.status, "cohere");
  }

  let json;
  try {
    json = await resp.json();
  } catch {
    throw new ProviderError("non_json_response");
  }

  // Cohere v2: { message: { content: [ { type:"text", text:"..." } ] } }
  const parts = json?.message?.content;
  const text = Array.isArray(parts)
    ? parts.map((p) => (typeof p?.text === "string" ? p.text : "")).join("")
    : "";
  return ensureNonEmpty(text);
}

// ---------------------------------------------------------------------------
// Claude (Anthropic) — paid Premium only; the router puts it first for
// signed-in Premium accounts and never for anyone else.
// ---------------------------------------------------------------------------

// Haiku 5.5 always thinks a little (adaptive); effort sets how much. Quick,
// formulaic tasks get "low"; stories and quizzes, which need more planning,
// get "medium". Anything not listed gets "low".
const CLAUDE_EFFORT = {
  essay_generation: "low",
  essay_hints: "low",
  essay_scoring: "low",
  my_texts_generation: "low",
  reading_from_set: "low",
  speed_reading: "low",
  speaking_conversation: "low",
  story_generation: "medium",
  story_choices: "medium",
  grammar_quiz_generation: "medium",
};

export const claudeEffortFor = (task) => CLAUDE_EFFORT[task] ?? "low";

// Room for the model's thinking plus the answer (both count against it).
const CLAUDE_MAX_TOKENS = 16_000;
export const CLAUDE_TIMEOUT_MS = 25_000;

const CLAUDE_JSON_SYSTEM =
  "Reply with only the JSON the user asks for: no Markdown code fences and no text before or after it.";

// Built per request (cheap); a test seam replaces it.
let makeAnthropicClient = (env) =>
  new Anthropic({
    apiKey: env.ANTHROPIC_API_KEY,
    // No retry and a short wait: the site gives up on an AI request after
    // 45 s, and a stuck Claude must leave the free chain time to answer.
    maxRetries: 0,
    timeout: CLAUDE_TIMEOUT_MS,
  });

/** Test seam: replaces the Anthropic client factory; returns a restore function. */
export function __setAnthropicClientFactory(factory) {
  const previous = makeAnthropicClient;
  makeAnthropicClient = factory;
  return () => {
    makeAnthropicClient = previous;
  };
}

async function callClaude(request, env) {
  const client = makeAnthropicClient(env);
  // No temperature: Haiku 5.5 accepts only the default sampling settings.
  const params = {
    model: modelFor("claude", env),
    max_tokens: Math.min(Math.max(CLAUDE_MAX_TOKENS, request.maxTokens ?? 0), 32_000),
    output_config: { effort: claudeEffortFor(request.task) },
    messages: [{ role: "user", content: request.prompt }],
  };
  if (request.responseFormat === "json") {
    params.system = CLAUDE_JSON_SYSTEM;
  }

  let message;
  try {
    message = await client.messages.create(params);
  } catch (err) {
    if (err instanceof Anthropic.APIConnectionTimeoutError) throw new ProviderError("timeout");
    if (err instanceof Anthropic.APIError && typeof err.status === "number") {
      // 529 = overloaded: like a rate limit, park it for the cooldown.
      if (err.status === 529) throw new ProviderError("overloaded", { status: 529, cooldown: true });
      throw errorForStatus(err.status, "claude");
    }
    throw new ProviderError("network");
  }

  if (message.stop_reason === "refusal") throw new ProviderError("refusal");
  if (message.stop_reason === "max_tokens") throw new ProviderError("truncated");

  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  return ensureNonEmpty(text);
}

// ---------------------------------------------------------------------------
// Adapter registry
// ---------------------------------------------------------------------------

export const PROVIDERS = {
  claude: {
    name: "claude",
    isConfigured: (env) => Boolean(env.ANTHROPIC_API_KEY),
    generate: (request, env) => callClaude(request, env),
  },
  gemini: {
    name: "gemini",
    isConfigured: (env) => Boolean(env.GEMINI_API_KEY),
    generate: (request, env) => callGemini(request, env),
  },
  groq: {
    name: "groq",
    isConfigured: (env) => Boolean(env.GROQ_API_KEY),
    generate: (request, env) =>
      callOpenAICompatible({
        providerName: "groq",
        baseURL: "https://api.groq.com/openai/v1/chat/completions",
        apiKey: env.GROQ_API_KEY,
        model: modelFor("groq", env),
        request,
      }),
  },
  cerebras: {
    name: "cerebras",
    isConfigured: (env) => Boolean(env.CEREBRAS_API_KEY),
    generate: (request, env) =>
      callOpenAICompatible({
        providerName: "cerebras",
        baseURL: "https://api.cerebras.ai/v1/chat/completions",
        apiKey: env.CEREBRAS_API_KEY,
        model: modelFor("cerebras", env),
        request,
      }),
  },
  cohere: {
    name: "cohere",
    isConfigured: (env) => Boolean(env.COHERE_API_KEY),
    generate: (request, env) => callCohere(request, env),
  },
  deepseek: {
    name: "deepseek",
    isConfigured: (env) => Boolean(env.DEEPSEEK_API_KEY),
    generate: (request, env) =>
      callOpenAICompatible({
        providerName: "deepseek",
        baseURL: "https://api.deepseek.com/chat/completions",
        apiKey: env.DEEPSEEK_API_KEY,
        model: modelFor("deepseek", env),
        request,
      }),
  },
};

export function describeModels(env) {
  return Object.fromEntries(
    Object.keys(PROVIDERS).map((p) => [p, modelFor(p, env)])
  );
}

// Re-exported only so callers can log a friendly note if they want.
export { logDebug };
