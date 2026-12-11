/**
 * WordAround — Gemini proxy Worker.
 *
 * Wire contract with the iOS app (`GrammarQuizAIHTTPClient`):
 *   POST  /
 *   body: { "prompt": "<full prompt>" }
 *   resp: { "text": "<model output>" }
 *   err:  { "error": "<message>" }   (HTTP 4xx/5xx)
 *
 * The Gemini API key lives ONLY as the Cloudflare Worker secret
 * `GEMINI_API_KEY`. Set it once with:
 *   wrangler secret put GEMINI_API_KEY
 *
 * The iOS app never sees the key — it only knows this Worker's URL.
 *
 * Additional path-routed endpoints:
 *   POST /api/describe-picture/random-image  → Unsplash proxy
 *   POST /api/shadowing/phrases              → Gemini phrase generation (JSON)
 *   POST /api/pronunciation/content          → Gemini pronunciation items (JSON)
 *   POST /api/speech/azure-token             → short-lived Azure Speech token
 *   GET  /api/billing/status, POST /api/billing/{checkout,portal,webhook}
 *                                            → paid Premium through Paddle (billing.js)
 *
 * Paid Premium accounts (web only: a verified Firebase token + an active
 * Paddle subscription) get Claude Haiku first on `POST /`, then the free
 * chain; everyone else, the iOS app included, is served exactly as before.
 *
 * Extra secrets (set once, never committed):
 *   wrangler secret put UNSPLASH_ACCESS_KEY
 *   wrangler secret put AZURE_SPEECH_KEY
 *   wrangler secret put AZURE_SPEECH_REGION
 */

import { routeAIRequest } from "./router/router.js";
import { AUDIO_SECONDS_HEADER, withAuth } from "./auth.js";
import { BILLING_PREFIX, handleBilling } from "./billing.js";

const JSON_HEADERS = {
  "Content-Type": "application/json",
  // Permissive CORS so the same Worker can be hit from a future web client.
  // The iOS URLSession path is unaffected.
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const DESCRIBE_PICTURE_PATH = "/api/describe-picture/random-image";
const UNSPLASH_RANDOM_ENDPOINT =
  "https://api.unsplash.com/photos/random?orientation=landscape&content_filter=high";

const SHADOWING_PHRASES_PATH = "/api/shadowing/phrases";
const PRONUNCIATION_CONTENT_PATH = "/api/pronunciation/content";
const SPEAKING_TOPIC_PATH = "/api/speaking/topic";
const AZURE_TOKEN_PATH = "/api/speech/azure-token";
const LISTENING_TRANSCRIBE_PATH = "/api/listening/transcribe";

/* Wrapped below by withAuth (auth.js): CORS for the site's own origins, the
   Firebase sign-in check, a per-person rate limit and the per-person daily
   count of AI requests (usage.js, D1). The endpoints are untouched. */
/* `auth` = { uid, premium } from withAuth: uid of a verified Firebase token
   (null without one, e.g. the iOS app today), premium = paid Premium now. */
const app = {
  async fetch(request, env, ctx, auth = { uid: null, premium: false }) {
    // CORS preflight — harmless for iOS, required if you ever hit this
    // Worker from a browser.
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: JSON_HEADERS });
    }

    const pathname = new URL(request.url).pathname;

    // Paid Premium (Paddle): status (GET), checkout, portal, webhook.
    if (pathname.startsWith(BILLING_PREFIX)) {
      return handleBilling(request, env, auth);
    }

    if (request.method !== "POST") {
      return jsonError("Only POST is supported.", 405);
    }

    // Path-routed endpoints. Anything else falls through to the default
    // Gemini prompt proxy below, preserving the existing `POST /` contract
    // used by feedback/topic generation.

    if (pathname === DESCRIBE_PICTURE_PATH) {
      return handleDescribePictureRandomImage(env);
    }

    if (pathname === AZURE_TOKEN_PATH) {
      return handleAzureSpeechToken(env);
    }

    if (pathname === SHADOWING_PHRASES_PATH) {
      return handleShadowingPhrases(request, env);
    }

    if (pathname === PRONUNCIATION_CONTENT_PATH) {
      return handlePronunciationContent(request, env);
    }

    if (pathname === SPEAKING_TOPIC_PATH) {
      return handleSpeakingTopic(request, env);
    }

    if (pathname === LISTENING_TRANSCRIBE_PATH) {
      return handleListeningTranscribe(request, env);
    }

    // Default `POST /` — the generic prompt proxy used by grammar quiz,
    // essays, speaking feedback, and conversation/debate replies. The body
    // is unchanged ({ prompt, responseMimeType? }) plus an OPTIONAL `task`
    // hint that selects the provider priority chain. iOS never names a
    // provider — only (optionally) the task type.
    return handlePromptProxy(request, env, auth);
  },
};

export default withAuth(app);

/**
 * Generic prompt proxy. Preserves the original wire contract:
 *   Request  → { "prompt": "...", "responseMimeType"?: "application/json", "task"?: "..." }
 *   Response → { "text": "<model output>" }
 *
 * All provider selection / fallback / cooldown / validation happens inside
 * `routeAIRequest`. The response shape is byte-for-byte compatible with what
 * the iOS clients already decode (`{ text }`), with optional debug-only
 * metadata appended (which the clients ignore).
 */
async function handlePromptProxy(request, env, auth = {}) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError("Request body must be valid JSON.", 400);
  }

  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) {
    return jsonError("Missing or empty 'prompt' field.", 400);
  }

  const requestedMime =
    typeof body?.responseMimeType === "string" ? body.responseMimeType.trim() : "";
  const responseFormat =
    requestedMime === "application/json" ? "json" : "text";

  // Optional task hint. Unknown / missing → the router defaults to the
  // analysis chain (Gemini first), preserving the original behavior.
  const task = typeof body?.task === "string" && body.task.trim().length > 0
    ? body.task.trim()
    : "analysis_default";

  const result = await routeAIRequest(
    {
      task,
      prompt,
      responseFormat,
      temperature: 0.4,
      maxTokens: 2048,
      meta: { languageCode: typeof body?.languageCode === "string" ? body.languageCode : "" },
    },
    env,
    // Paid Premium: Claude Haiku first, then the same free chain as everyone.
    { premium: auth.premium === true }
  );

  if (result.error || typeof result.text !== "string" || result.text.length === 0) {
    // No provider could serve this prompt. Surface an error so the iOS app's
    // existing fallback / error handling takes over (unchanged behavior).
    return jsonError("AI request failed: all providers unavailable.", 502);
  }

  return new Response(
    JSON.stringify({
      text: result.text,
      // Debug-only metadata; iOS decoders ignore unknown fields.
      providerUsed: result.providerUsed,
      fallbackUsed: result.fallbackUsed,
    }),
    { status: 200, headers: JSON_HEADERS }
  );
}

function jsonError(message, status) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: JSON_HEADERS,
  });
}

/**
 * Shadowing — generates a set of fresh target phrases in the learner's
 * target language via Gemini and returns strict JSON:
 *   { phrases: [ { id, text, translation, languageCode, level, category, tip } ] }
 *
 * Request body (from iOS `CloudflareShadowingPhraseClient`):
 *   { language, languageCode, level, category, count, avoidPhrases, seed }
 *
 * Provider keys never leave the Worker. The request is routed through the
 * FAST provider chain (Groq → Cerebras → Gemini); on total failure the router
 * returns a curated local fallback, and the iOS app keeps its own local
 * phrase sets as a deeper safety net.
 */
async function handleShadowingPhrases(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError("Request body must be valid JSON.", 400);
  }

  const language = typeof body?.language === "string" ? body.language.trim() : "";
  const languageCode =
    typeof body?.languageCode === "string" ? body.languageCode.trim() : "";
  const level = typeof body?.level === "string" ? body.level.trim() : "B1";
  const category =
    typeof body?.category === "string" ? body.category.trim() : "Daily phrases";
  const count = Math.min(Math.max(Number(body?.count) || 5, 1), 10);
  const avoidPhrases = Array.isArray(body?.avoidPhrases)
    ? body.avoidPhrases.filter((p) => typeof p === "string").slice(-30)
    : [];
  const seed =
    typeof body?.seed === "string" || typeof body?.seed === "number"
      ? String(body.seed)
      : String(Math.random());

  if (!language) {
    return jsonError("Missing 'language' field.", 400);
  }

  const avoidBlock =
    avoidPhrases.length > 0
      ? `\nDo NOT reuse or closely paraphrase any of these recent phrases:\n- ${avoidPhrases.join(
          "\n- "
        )}\n`
      : "\n";

  const prompt = `You are generating short speaking-practice phrases for a language learner to shadow (listen and repeat).

Target language: ${language}
CEFR level: ${level}
Category / theme: ${category}
Generate exactly ${count} phrases.
Variety seed: ${seed} (use it to make this set different from previous sets).
${avoidBlock}
Rules:
- Every "text" MUST be written in ${language} only. Never put English in "text" unless the target language is English.
- "translation" MUST be a natural English translation, for display only.
- Keep phrases natural, idiomatic and appropriate for ${level}.
- Each phrase is one sentence the learner can comfortably repeat aloud.
- "tip" is one short pronunciation/rhythm tip in English.
- Make the ${count} phrases distinct from each other.

Return ONLY strict minified JSON in exactly this shape, with no markdown:
{"phrases":[{"text":"...","translation":"...","tip":"..."}]}`;

  const result = await routeAIRequest(
    {
      task: "shadowing_phrase_generation",
      prompt,
      responseFormat: "json",
      temperature: 1.0,
      maxTokens: 2048,
      meta: { languageCode, language, level, seed },
    },
    env
  );

  if (result.error || !result.json) {
    return jsonError("Could not generate shadowing phrases.", 502);
  }

  const parsed = result.json;
  const sourcePhrases = Array.isArray(parsed?.phrases) ? parsed.phrases : [];
  const phrases = sourcePhrases
    .map((p) => ({
      id: crypto.randomUUID(),
      text: typeof p?.text === "string" ? p.text.trim() : "",
      translation: typeof p?.translation === "string" ? p.translation.trim() : "",
      languageCode,
      level,
      category,
      tip: typeof p?.tip === "string" ? p.tip.trim() : "",
    }))
    .filter((p) => p.text.length > 0)
    .slice(0, count);

  if (phrases.length === 0) {
    return jsonError("Gemini returned no usable phrases.", 502);
  }

  return new Response(JSON.stringify({ phrases }), {
    status: 200,
    headers: JSON_HEADERS,
  });
}

/**
 * Pronunciation Trainer — generates focused pronunciation practice items
 * (single words, minimal pairs, short sound-focused phrases) in the target
 * language via Gemini. Returns strict JSON:
 *   { items: [ { id, type, text, translation, languageCode, level,
 *               difficulty, focusSound, tip, example } ] }
 *
 * Request body (from iOS `CloudflarePronunciationContentClient`):
 *   { language, languageCode, level, difficulty, focus, count, avoidItems, seed }
 *
 * Provider keys never leave the Worker. The request is routed through the
 * FAST provider chain (Groq → Cerebras → Gemini); on total failure the router
 * returns curated local items, and the iOS app keeps its own local set too.
 */
async function handlePronunciationContent(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError("Request body must be valid JSON.", 400);
  }

  const language = typeof body?.language === "string" ? body.language.trim() : "";
  const languageCode =
    typeof body?.languageCode === "string" ? body.languageCode.trim() : "";
  const level = typeof body?.level === "string" ? body.level.trim() : "A2";
  const difficulty =
    typeof body?.difficulty === "string" ? body.difficulty.trim() : "balanced";
  const focus = typeof body?.focus === "string" ? body.focus.trim() : "mixed";
  const count = Math.min(Math.max(Number(body?.count) || 10, 1), 15);
  const avoidItems = Array.isArray(body?.avoidItems)
    ? body.avoidItems.filter((p) => typeof p === "string").slice(-40)
    : [];
  const seed =
    typeof body?.seed === "string" || typeof body?.seed === "number"
      ? String(body.seed)
      : String(Math.random());

  if (!language) {
    return jsonError("Missing 'language' field.", 400);
  }

  const avoidBlock =
    avoidItems.length > 0
      ? `\nDo NOT reuse any of these recent items:\n- ${avoidItems.join("\n- ")}\n`
      : "\n";

  const prompt = `You are generating focused PRONUNCIATION practice items for a language learner.
These are NOT full conversational sentences — they target specific sounds, difficult words, and minimal pairs.

Target language: ${language}
CEFR level: ${level}
Difficulty: ${difficulty}
Focus area: ${focus}
Generate exactly ${count} items.
Variety seed: ${seed} (use it to make this set different from previous sets).
${avoidBlock}
Each item has a "type", one of: "word", "minimalPair", "phrase", "sound".
- "word": a single difficult word.
- "minimalPair": two contrasting words separated by " / " (e.g. "ship / sheep").
- "phrase": a SHORT sound-focused phrase (max 5 words).
- "sound": an isolated sound or letter combination.

Rules:
- Every "text" MUST be written in ${language} only (never English unless the target language is English).
- Bias the set toward the focus area "${focus}".
- "translation" is a short natural English gloss, for display only (may be empty for pure "sound" items).
- "focusSound" names the specific sound/letters being trained (e.g. "rr", "th", "ü").
- "tip" is one short English tip on how to produce the sound.
- "example" is ONE short natural sentence in ${language} using the item (for an optional example playback).
- Make all ${count} items distinct.

Return ONLY strict minified JSON in exactly this shape, no markdown:
{"items":[{"type":"word","text":"...","translation":"...","focusSound":"...","tip":"...","example":"..."}]}`;

  const result = await routeAIRequest(
    {
      task: "pronunciation_content_generation",
      prompt,
      responseFormat: "json",
      temperature: 1.0,
      maxTokens: 2048,
      meta: { languageCode, language, level, seed },
    },
    env
  );

  if (result.error || !result.json) {
    return jsonError("Could not generate pronunciation items.", 502);
  }

  const parsed = result.json;
  const allowedTypes = new Set(["word", "minimalPair", "phrase", "sound"]);
  const sourceItems = Array.isArray(parsed?.items) ? parsed.items : [];
  const items = sourceItems
    .map((it) => ({
      id: crypto.randomUUID(),
      type: allowedTypes.has(it?.type) ? it.type : "word",
      text: typeof it?.text === "string" ? it.text.trim() : "",
      translation: typeof it?.translation === "string" ? it.translation.trim() : "",
      languageCode,
      level,
      difficulty,
      focusSound: typeof it?.focusSound === "string" ? it.focusSound.trim() : "",
      tip: typeof it?.tip === "string" ? it.tip.trim() : "",
      example: typeof it?.example === "string" ? it.example.trim() : "",
    }))
    .filter((it) => it.text.length > 0)
    .slice(0, count);

  if (items.length === 0) {
    return jsonError("Gemini returned no usable items.", 502);
  }

  return new Response(JSON.stringify({ items }), {
    status: 200,
    headers: JSON_HEADERS,
  });
}

/**
 * Speaking topic generation — produces one conversation topic in the target
 * language. Routed through the FAST provider chain (Groq → Cerebras → Gemini),
 * with a curated local fallback if every provider fails.
 *
 * Request body (from iOS `CloudflareSpeakingTopicAIClient`):
 *   { language, level, lengthMinutes, avoidTitles }
 *
 * Response (decoded directly by the iOS client):
 *   { title, description, promptContext, openingQuestion, category }
 */
async function handleSpeakingTopic(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError("Request body must be valid JSON.", 400);
  }

  const language = typeof body?.language === "string" ? body.language.trim() : "";
  const level = typeof body?.level === "string" ? body.level.trim() : "B1";
  const lengthMinutes = Math.min(Math.max(Number(body?.lengthMinutes) || 5, 1), 60);
  const avoidTitles = Array.isArray(body?.avoidTitles)
    ? body.avoidTitles.filter((t) => typeof t === "string").slice(-12)
    : [];

  if (!language) {
    return jsonError("Missing 'language' field.", 400);
  }

  const languageCode = language.slice(0, 2).toLowerCase();
  const seed = `${Date.now()}-${Math.random()}`;
  const avoidBlock =
    avoidTitles.length > 0
      ? `\nDo NOT reuse or closely paraphrase any of these recent topic titles:\n- ${avoidTitles.join(
          "\n- "
        )}\n`
      : "\n";

  const prompt = `You generate ONE speaking-practice conversation topic for a language learner.

Target language: ${language}
CEFR level: ${level}
Planned conversation length: about ${lengthMinutes} minutes.
Variety seed: ${seed} (use it to make this topic different from previous ones).
${avoidBlock}
Rules:
- "title" is a short topic title written in ${language}.
- "description" is one sentence in ${language} telling the learner what they will talk about.
- "openingQuestion" is the tutor's first friendly message/question in ${language} to start the conversation.
- "promptContext" is a SHORT instruction in English for the AI tutor describing how to run this conversation (kept server-side, not shown to the learner).
- "category" is a short English label (e.g. "Daily life", "Travel", "Discussion").
- Keep everything appropriate for level ${level}. Avoid sensitive, medical, legal, violent or sexual topics.

Return ONLY strict minified JSON in exactly this shape, no markdown:
{"title":"...","description":"...","openingQuestion":"...","promptContext":"...","category":"..."}`;

  const result = await routeAIRequest(
    {
      task: "speaking_topic_generation",
      prompt,
      responseFormat: "json",
      temperature: 1.0,
      maxTokens: 1024,
      meta: { languageCode, language, level, seed },
    },
    env
  );

  if (result.error || !result.json) {
    return jsonError("Could not generate a speaking topic.", 502);
  }

  const t = result.json;
  const title = typeof t?.title === "string" ? t.title.trim() : "";
  const description =
    typeof (t?.description ?? t?.prompt) === "string"
      ? String(t.description ?? t.prompt).trim()
      : "";
  const openingQuestion =
    typeof (t?.openingQuestion ?? t?.firstAIMessage) === "string"
      ? String(t.openingQuestion ?? t.firstAIMessage).trim()
      : "";
  const promptContext =
    typeof (t?.promptContext ?? t?.context) === "string"
      ? String(t.promptContext ?? t.context).trim()
      : "";
  const category =
    typeof t?.category === "string" && t.category.trim().length > 0
      ? t.category.trim()
      : "Conversation";

  if (!title || !description || !openingQuestion || !promptContext) {
    return jsonError("Generated topic was missing required fields.", 502);
  }

  return new Response(
    JSON.stringify({
      title,
      description,
      openingQuestion,
      promptContext,
      category,
      fallbackUsed: result.fallbackUsed,
    }),
    { status: 200, headers: JSON_HEADERS }
  );
}

/**
 * Azure Speech — issues a short-lived (~10 min) auth token so the iOS app
 * can call Azure Pronunciation Assessment WITHOUT ever embedding the
 * subscription key. Returns: { token, region }.
 *
 * Secrets (set once, never committed):
 *   wrangler secret put AZURE_SPEECH_KEY
 *   wrangler secret put AZURE_SPEECH_REGION
 */
async function handleAzureSpeechToken(env) {
  const key = env.AZURE_SPEECH_KEY;
  const region = env.AZURE_SPEECH_REGION;

  if (!key || !region) {
    return jsonError(
      "Worker is missing AZURE_SPEECH_KEY or AZURE_SPEECH_REGION secret.",
      500
    );
  }

  const issueURL = `https://${region}.api.cognitive.microsoft.com/sts/v1.0/issueToken`;

  let azureResp;
  try {
    azureResp = await fetch(issueURL, {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": key,
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": "0",
      },
    });
  } catch (e) {
    return jsonError(`Azure token network error: ${String(e)}`, 502);
  }

  if (azureResp.status === 401 || azureResp.status === 403) {
    return jsonError("Azure rejected the speech credentials.", 502);
  }
  if (!azureResp.ok) {
    return jsonError(`Azure token error (${azureResp.status}).`, 502);
  }

  let token;
  try {
    token = await azureResp.text();
  } catch {
    return jsonError("Azure returned an unreadable token.", 502);
  }

  if (!token || token.trim().length === 0) {
    return jsonError("Azure returned an empty token.", 502);
  }

  return new Response(JSON.stringify({ token, region }), {
    status: 200,
    headers: JSON_HEADERS,
  });
}

/**
 * Listening transcription — receives a multipart audio/video upload, runs it
 * through Cloudflare Workers AI Whisper (free, no API key needed), and returns
 * timed subtitle cues + full transcript to the iOS ImportVideo flow.
 *
 *   POST /api/listening/transcribe
 *   body: multipart/form-data { file, language?, level?, mode? }
 *   resp: { transcriptText, subtitles[], vttText, durationSeconds, detectedLanguage }
 */
async function handleListeningTranscribe(request, env) {
  const MAX_BYTES = 20 * 1024 * 1024; // 20 MB — Workers AI Whisper limit

  let form;
  try {
    form = await request.formData();
  } catch {
    return jsonError("Request must be multipart/form-data.", 400);
  }

  const file = form.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return jsonError("No file was uploaded.", 400);
  }
  if (file.size > MAX_BYTES) {
    return jsonError("That file is too large. Please upload audio under 20 MB.", 413);
  }

  const language = typeof form.get("language") === "string" ? form.get("language").trim() : undefined;

  let arrayBuffer;
  try {
    arrayBuffer = await file.arrayBuffer();
  } catch {
    return jsonError("Could not read the uploaded file.", 400);
  }

  let result;
  try {
    result = await env.AI.run("@cf/openai/whisper-large-v3-turbo", {
      audio: arrayBufferToBase64(arrayBuffer),
      ...(language ? { language } : {}),
    });
  } catch (e) {
    const msg = typeof e?.message === "string" ? e.message : "unknown";
    console.error(JSON.stringify({ event: "whisper_error", error: msg }));
    if (msg.toLowerCase().includes("too large") || msg.includes("413")) {
      return jsonError("That file is too large to transcribe.", 413);
    }
    return jsonError("Transcription failed. Please try another file.", 500);
  }

  const transcriptText = typeof result?.text === "string" ? result.text.trim() : "";
  if (!transcriptText) {
    return jsonError("No speech could be transcribed from this file.", 422);
  }

  // Build subtitle cues from VTT (preferred) or word-level timing.
  let subtitles = [];
  let vttText = "";
  let durationSeconds = null;

  if (typeof result?.vtt === "string" && result.vtt.includes("-->")) {
    vttText = result.vtt;
    subtitles = parseVTTtoCues(result.vtt);
    if (shouldMergeCues(subtitles)) {
      subtitles = mergeCuesToSentences(subtitles);
      vttText = cuesToVTT(subtitles);
    }
    durationSeconds = subtitles.length > 0 ? subtitles[subtitles.length - 1].endTime : null;
  } else if (Array.isArray(result?.words) && result.words.length > 0) {
    subtitles = groupWordsToCues(result.words);
    vttText = cuesToVTT(subtitles);
    durationSeconds = subtitles.length > 0 ? subtitles[subtitles.length - 1].endTime : null;
  }

  // Audio length for the monthly transcription cap (limits.js): the last cue's
  // end, or, without cues, an estimate from the file size at ~128 kbit/s.
  // withAuth reads and removes this header; the client never sees it.
  const countedSeconds =
    typeof durationSeconds === "number" && durationSeconds > 0
      ? durationSeconds
      : Math.max(1, file.size / 16_000);

  return new Response(
    JSON.stringify({ transcriptText, subtitles, vttText, durationSeconds, detectedLanguage: result?.language ?? null }),
    {
      status: 200,
      headers: { ...JSON_HEADERS, [AUDIO_SECONDS_HEADER]: String(Math.ceil(countedSeconds)) },
    }
  );
}

function parseVTTtoCues(vttText) {
  const cues = [];
  let index = 0;
  for (const block of vttText.split(/\n\s*\n/)) {
    if (!block.includes("-->")) continue;
    const lines = block.trim().split("\n");
    const timingLine = lines.find((l) => l.includes("-->"));
    if (!timingLine) continue;
    const parts = timingLine.split("-->").map((s) => s.trim());
    const startTime = parseVTTTimestamp(parts[0]);
    const endTime = parseVTTTimestamp((parts[1] ?? "").split(" ")[0]);
    const text = lines.filter((l) => !l.includes("-->") && !/^\d+$/.test(l.trim())).join(" ").trim();
    if (text && endTime > startTime) {
      cues.push({ id: `cue-${index}`, startTime, endTime, text, order: index });
      index++;
    }
  }
  return cues;
}

function parseVTTTimestamp(ts) {
  const parts = ts.split(":").map(Number);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return Number(ts) || 0;
}

function groupWordsToCues(words) {
  const MAX_WORDS = 14;
  const MAX_SECS = 8;
  const cues = [];
  let i = 0;
  while (i < words.length) {
    const startTime = words[i].start ?? 0;
    const buf = [];
    let j = i;
    while (j < words.length) {
      const w = words[j];
      const token = (w.word ?? w.text ?? "").trim();
      if (token) buf.push(token);
      const isSentenceEnd = /[.!?]$/.test(token);
      j++;
      if (isSentenceEnd || buf.length >= MAX_WORDS || (w.end ?? 0) - startTime >= MAX_SECS) break;
    }
    const endTime = words[j - 1].end ?? startTime;
    const text = buf.join(" ").trim();
    if (text) cues.push({ id: `cue-${cues.length}`, startTime, endTime, text, order: cues.length });
    i = j;
  }
  return cues;
}

function shouldMergeCues(cues) {
  if (cues.length <= 1) return false;
  const totalWords = cues.reduce(
    (sum, c) => sum + c.text.trim().split(/\s+/).filter(Boolean).length,
    0
  );
  return totalWords / cues.length < 3;
}

function mergeCuesToSentences(cues) {
  const MAX_WORDS = 14;
  const MAX_SECS = 8;
  const merged = [];
  let i = 0;

  while (i < cues.length) {
    const texts = [cues[i].text.trim()];
    let startTime = cues[i].startTime;
    let endTime = cues[i].endTime;
    let j = i + 1;

    while (j < cues.length) {
      const prev = texts[texts.length - 1];
      if (/[.!?]["']?\s*$/.test(prev)) break;

      const nextText = cues[j].text.trim();
      const combinedWords =
        texts.join(" ").split(/\s+/).filter(Boolean).length +
        nextText.split(/\s+/).filter(Boolean).length;
      if (combinedWords > MAX_WORDS || cues[j].endTime - startTime > MAX_SECS) break;

      texts.push(nextText);
      endTime = cues[j].endTime;
      j++;
    }

    const text = texts.join(" ").replace(/\s+/g, " ").trim();
    if (text) {
      merged.push({ id: `cue-${merged.length}`, startTime, endTime, text, order: merged.length });
    }
    i = j > i + 1 ? j : i + 1;
  }

  return merged;
}

function cuesToVTT(cues) {
  if (cues.length === 0) return "";
  const lines = ["WEBVTT", ""];
  for (const c of cues) {
    lines.push(String(c.order + 1));
    lines.push(`${formatVTTTime(c.startTime)} --> ${formatVTTTime(c.endTime)}`);
    lines.push(c.text);
    lines.push("");
  }
  return lines.join("\n");
}

function formatVTTTime(secs) {
  const ms = Math.floor((secs % 1) * 1000);
  const t = Math.floor(secs);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}.${String(ms).padStart(3,"0")}`;
}

/** Workers AI Whisper expects base64-encoded audio, not a raw byte array. */
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * Describe Picture — fetches a random landscape photo from Unsplash and
 * returns a simplified shape the iOS app can decode directly:
 *   { id, imageURL, authorName, authorURL, altDescription, description }
 *
 * The Unsplash access key lives ONLY as the Worker secret
 * `UNSPLASH_ACCESS_KEY`. Set it once with:
 *   wrangler secret put UNSPLASH_ACCESS_KEY
 * The iOS app never sees the key — it only knows this Worker's URL.
 */
async function handleDescribePictureRandomImage(env) {
  if (!env.UNSPLASH_ACCESS_KEY) {
    return jsonError("Worker is missing UNSPLASH_ACCESS_KEY secret.", 500);
  }

  let unsplashResp;
  try {
    unsplashResp = await fetch(UNSPLASH_RANDOM_ENDPOINT, {
      headers: {
        Authorization: `Client-ID ${env.UNSPLASH_ACCESS_KEY}`,
        "Accept-Version": "v1",
      },
    });
  } catch (e) {
    return jsonError(`Upstream network error: ${String(e)}`, 502);
  }

  if (unsplashResp.status === 401 || unsplashResp.status === 403) {
    // Auth/quota problem — never echo the provider's body (may hint at key).
    return jsonError("Image provider rejected the request.", 502);
  }
  if (unsplashResp.status === 429) {
    return jsonError("Image provider rate limit reached.", 429);
  }
  if (!unsplashResp.ok) {
    return jsonError(`Image provider error (${unsplashResp.status}).`, 502);
  }

  let photo;
  try {
    photo = await unsplashResp.json();
  } catch {
    return jsonError("Image provider returned a non-JSON response.", 502);
  }

  const imageURL =
    photo?.urls?.regular ?? photo?.urls?.full ?? photo?.urls?.raw ?? "";
  const id = typeof photo?.id === "string" ? photo.id : "";

  if (!id || typeof imageURL !== "string" || imageURL.length === 0) {
    return jsonError("Image provider returned no usable image.", 502);
  }

  const authorName =
    typeof photo?.user?.name === "string" && photo.user.name.trim().length > 0
      ? photo.user.name.trim()
      : "Unknown";
  const authorURL =
    typeof photo?.user?.links?.html === "string"
      ? photo.user.links.html
      : "https://unsplash.com";
  // What the photo shows, in Unsplash's words (either may be empty). The
  // feedback AI never sees the image itself, so the web app gives it these to
  // tell a description of this photo from one of some other scene. Clients
  // that do not know the keys (iOS Codable) ignore them.
  const altDescription =
    typeof photo?.alt_description === "string" ? photo.alt_description.trim() : "";
  const description =
    typeof photo?.description === "string" ? photo.description.trim() : "";

  return new Response(
    JSON.stringify({ id, imageURL, authorName, authorURL, altDescription, description }),
    { status: 200, headers: JSON_HEADERS }
  );
}
