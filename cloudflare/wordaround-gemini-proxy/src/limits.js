/**
 * WordAround Worker — server caps per signed-in account, from the D1 counts
 * (usage.js, table ai_usage). Requests without a sign-in (the iOS app today)
 * are never capped here.
 *
 *   Free account     FREE_REQUESTS_PER_DAY                 (default 60)   all requests, abuse cap
 *   Premium account  PREMIUM_REQUESTS_PER_DAY              (default 400)  all requests, fair use
 *                    PREMIUM_TRANSCRIBE_MINUTES_PER_MONTH  (default 300)  audio minutes
 *                    PREMIUM_AZURE_TOKENS_PER_MONTH        (default 60)   pronunciation (token) requests
 *
 * Over a cap the request is refused before any provider is called:
 *   402 { error: "limit", kind: "ai" | "conversation" | "story" | "transcription" }
 *
 * Days and months are UTC. Counts are written after each answer, so two
 * requests at the same moment can both pass at the edge; the caps are soft.
 * Switch all of it off with the var LIMITS = "off".
 */

import { usageDay } from "./usage.js";

/** usage kind under which listening_transcribe records its audio seconds. */
export const TRANSCRIBE_SECONDS_KIND = "listening_transcribe_seconds";

const DEFAULTS = {
  FREE_REQUESTS_PER_DAY: 60,
  PREMIUM_REQUESTS_PER_DAY: 400,
  PREMIUM_TRANSCRIBE_MINUTES_PER_MONTH: 300,
  PREMIUM_AZURE_TOKENS_PER_MONTH: 60,
};

const capOf = (env, name) => {
  const raw = env?.[name];
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULTS[name];
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULTS[name];
};

export const limitsEnabled = (env) => String(env?.LIMITS ?? "on").toLowerCase() !== "off";

/** Which of the site's allowance kinds a usage kind belongs to. */
export const limitKindFor = (usageKind) => {
  if (usageKind === "speaking_conversation") return "conversation";
  if (typeof usageKind === "string" && usageKind.startsWith("story_")) return "story";
  if (usageKind === "listening_transcribe") return "transcription";
  return "ai";
};

/** First day of `now`'s UTC month, YYYY-MM-DD. */
const monthStart = (now) => `${usageDay(now).slice(0, 7)}-01`;

/**
 * The cap this request would go over, or null when it may run.
 * @returns {Promise<null | { kind: string, cap: string }>}
 */
export const checkLimit = async (db, { env, uid, premium, kind, now }) => {
  if (!db || !uid || !kind || !limitsEnabled(env)) return null;

  const usage = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN day = ?2 AND kind <> ?4 THEN count END), 0) AS today,
         COALESCE(SUM(CASE WHEN kind = ?4 THEN count END), 0) AS transcribe_seconds,
         COALESCE(SUM(CASE WHEN kind = 'azure_speech_token' THEN count END), 0) AS azure_tokens
       FROM ai_usage WHERE uid = ?1 AND day >= ?3`,
    )
    .bind(uid, usageDay(now), monthStart(now), TRANSCRIBE_SECONDS_KIND)
    .first();

  const today = Number(usage?.today ?? 0);
  const over = (cap) => ({ kind: limitKindFor(kind), cap });

  if (!premium) {
    return today >= capOf(env, "FREE_REQUESTS_PER_DAY") ? over("free_daily") : null;
  }
  if (today >= capOf(env, "PREMIUM_REQUESTS_PER_DAY")) return over("premium_daily");
  if (
    kind === "listening_transcribe" &&
    Number(usage?.transcribe_seconds ?? 0) >= capOf(env, "PREMIUM_TRANSCRIBE_MINUTES_PER_MONTH") * 60
  ) {
    return over("premium_transcription_monthly");
  }
  if (
    kind === "azure_speech_token" &&
    Number(usage?.azure_tokens ?? 0) >= capOf(env, "PREMIUM_AZURE_TOKENS_PER_MONTH")
  ) {
    return over("premium_pronunciation_monthly");
  }
  return null;
};
