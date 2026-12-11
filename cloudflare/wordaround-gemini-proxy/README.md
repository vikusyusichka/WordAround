# WordAround — Gemini proxy Worker

Cloudflare Worker that hides the Gemini API key from the iOS bundle.
The iOS app stores only this Worker's URL; the key lives as a Wrangler
secret on Cloudflare's side.

## Architecture

```
iOS app (GrammarQuizAIHTTPClient)
   POST { "prompt": "..." }
        │
        ▼
Cloudflare Worker  (this directory)
   reads env.GEMINI_API_KEY
        │
        ▼
Gemini API (generativelanguage.googleapis.com)
        │
        ▼
   { "text": "..." }  back to iOS
```

## One-time setup

```bash
cd cloudflare/wordaround-gemini-proxy
npm install                 # installs Wrangler locally
npx wrangler login          # opens browser to authorize
npx wrangler secret put GEMINI_API_KEY
# paste your Gemini API key when prompted — it is uploaded directly to
# Cloudflare and never written to disk.
```

## Deploy

```bash
npx wrangler deploy
```

Wrangler prints the public URL, e.g.
`https://wordaround-gemini-proxy.<your-account>.workers.dev`.

Paste it into `GrammarQuizAIConfiguration.endpointURL` in the iOS app:

```swift
static let endpointURL: URL? = URL(string:
  "https://wordaround-gemini-proxy.<your-account>.workers.dev"
)
```

## Local development

```bash
npx wrangler dev            # exposes a local URL for testing
```

You can point the iOS app at the local URL temporarily for end-to-end
testing.

## Smoke test

```bash
curl -X POST https://wordaround-gemini-proxy.<your-account>.workers.dev \
  -H "Content-Type: application/json" \
  -d '{"prompt":"Return a JSON object {\"text\":\"hello\"}."}'
```

Expected response:

```json
{ "text": "..." }
```

## Security verification

In the project root:

```bash
grep -R "AIza" WordAround           # should NOT match any Gemini key
grep -R "GEMINI_API_KEY" WordAround # should NOT match a literal value
```

The only `AIza` hit allowed inside `WordAround/` is the Firebase iOS
key in `GoogleService-Info.plist`, which is by design client-side and
restricted by Firebase Auth / Firestore rules.

## Paid Premium (Paddle + Claude Haiku)

Web only. A request with a verified Firebase token whose account has a running
Paddle subscription gets **Claude Haiku 5.5** first on `POST /`, then the free
chain as fallback, and higher server caps. Requests without a token (the iOS
app today) and free accounts are served exactly as before; free signed-in
accounts get a daily abuse cap.

| File | What |
|---|---|
| `src/billing.js` | `/api/billing/*`: status, checkout, portal, Paddle webhook (signature check) |
| `src/entitlements.js` | D1 table `entitlements`: who has Premium, `isPremium(env, uid)` |
| `src/limits.js` | Caps per signed-in account, from the `ai_usage` counts → `402 { error: "limit", kind }` |
| `src/router/providers.js` | `claude` provider (`@anthropic-ai/sdk`), effort per task |
| `schema/entitlements.sql` | The table + an `ai_usage (uid, day)` index for the caps |
| `test/*.test.mjs` | `npm test` (Node 22.5+, uses the built-in SQLite) |

### API

All JSON. `uid` comes only from the `Authorization: Bearer <Firebase ID token>` header.

| Call | Answer |
|---|---|
| `GET /api/billing/status` (signed in) | `200 { premium, status, plan, trialEndsAt, renewsAt, cancelAtPeriodEnd, trialAvailable }` — `status` is `none`/`trialing`/`active`/`past_due`/`paused`/`canceled`, `plan` `monthly`/`yearly`/null, times epoch millis or null. `401` signed out |
| `POST /api/billing/checkout {plan}` (signed in) | `200 { transactionId }` (open with `Paddle.Checkout.open({ transactionId })`). Trial price if the account never had a subscription, else the price without trial. `400` bad plan, `401`, `409` already Premium, `503` prices/key not set, `502` Paddle failed |
| `POST /api/billing/portal` (signed in) | `200 { url }` Paddle customer portal. `404` never subscribed, `502` Paddle failed |
| `POST /api/billing/webhook` (Paddle only) | `200 { received: true }`; `401` bad/old signature. No CORS or token check |
| Any AI call over a cap (signed in) | `402 { error: "limit", kind: "ai" \| "conversation" \| "story" \| "transcription" }`, before any provider is called |

Premium = status `trialing`/`active` while the period runs (+1 h for Paddle's
renewal webhook to arrive), or `past_due` for 3 days after the first failed renewal.

Caps (vars, defaults): free signed-in `FREE_REQUESTS_PER_DAY` 60 (all requests);
Premium `PREMIUM_REQUESTS_PER_DAY` 400, `PREMIUM_TRANSCRIBE_MINUTES_PER_MONTH` 300
(audio length, counted as kind `listening_transcribe_seconds`),
`PREMIUM_AZURE_TOKENS_PER_MONTH` 60 (pronunciation). Days and months are UTC.

Claude effort: `low` for essay_generation, essay_hints, essay_scoring,
my_texts_generation, reading_from_set, speed_reading, speaking_conversation and
any other task; `medium` for story_generation, story_choices, grammar_quiz_generation.

### Set up (sandbox)

1. **Paddle sandbox** (sandbox-vendors.paddle.com):
   - Catalog → Products → "WordAround Premium" with four prices:
     monthly 5,99 € **with** 30-day trial, monthly 5,99 € without trial,
     yearly 47,99 € **with** 30-day trial, yearly 47,99 € without trial.
     Trial prices must require a payment method (card up front).
   - Developer tools → Authentication → API key (server side) → `PADDLE_API_KEY`;
     a client-side token for the site (`VITE_PADDLE_CLIENT_TOKEN`).
   - Developer tools → Notifications → new destination
     `https://<worker url>/api/billing/webhook`, events: `subscription.*`
     (created, updated, activated, trialing, past_due, canceled, paused, resumed)
     and `transaction.completed`. Its secret key → `PADDLE_WEBHOOK_SECRET`.
   - Checkout settings → default payment link: the site's page that loads Paddle.js;
     approve the site's domain.
2. **Secrets and vars** (from this folder):
   ```
   npx wrangler secret put ANTHROPIC_API_KEY
   npx wrangler secret put PADDLE_API_KEY
   npx wrangler secret put PADDLE_WEBHOOK_SECRET
   ```
   Put the four `pri_…` ids in `wrangler.toml` (`PADDLE_PRICE_*`, commented out
   there) or as dashboard variables. `PADDLE_ENV = "sandbox"` until going live.
3. **Table** (after `schema/usage.sql`, which is live already; adds a table and three indexes, changes no data):
   `npx wrangler d1 execute wordaround-usage --remote --file schema/entitlements.sql`
4. `npm test`, then `npx wrangler deploy`.
5. Check: `GET /api/billing/status` with a token answers `trialAvailable: true`;
   a sandbox checkout with card `4242 4242 4242 4242` leads to a `trialing` row:
   `npx wrangler d1 execute wordaround-usage --remote --command "SELECT * FROM entitlements"`.

**Before deploying, note:** `LIMITS = "on"` caps every signed-in web account
without Premium at 60 AI requests a day from the moment of deploy. Check the
daily counts first (query in the web repo's `docs/worker-auth/README.md`) or
set `LIMITS = "off"` until the site's paid Premium is live.

Going live later: `PADDLE_ENV = "production"`, live API key, live webhook secret
and live price ids; nothing else changes.

### Turning it off / rollback

- Premium AI only: `PREMIUM_MODEL = "off"` (Premium accounts use the free chain).
- Caps only: `LIMITS = "off"`.
- Everything: roll back to the previous Worker version (dashboard → Deployments,
  or `npx wrangler rollback`). The `entitlements` table can stay; the old code
  never reads it. Subscriptions keep running in Paddle — pause the notification
  destination so Paddle does not keep retrying.

### Known gaps

- A buyer could open a Paddle checkout for a trial price directly with Paddle.js
  (not through `/checkout`). A second free month for the same account is not
  granted (logged `second trial … refused`); cancel such subscriptions in Paddle.
- Caps are checked before and counted after each answer, so parallel requests
  can pass the edge by a few. Audio minutes are counted from the last subtitle's
  end (or estimated from the file size at 128 kbit/s).
- The webhook relies on Paddle copying the checkout's `custom_data.uid` onto the
  subscription (Paddle documents this). `transaction.completed` also stores the
  customer and subscription ids, so later events match even without it. Confirm
  in the sandbox that the first `subscription.created` leads to a row (step 5).
- Claude gets 25 s and no retry, so the free chain still has time before the
  site's own 45 s timeout.
