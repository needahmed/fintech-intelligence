# Fintech Morning Briefing — Full Build Spec

## What This Is

A CLI tool I run every morning. It fetches articles from fintech/stablecoin/MENA RSS feeds, scores each one using the Kimi K2 AI model, and saves the worthy ones to a Notion database. I then open Notion, pick the best item, and write a LinkedIn post about it.

Run time: 3–5 minutes. Zero interaction needed during the run.

---

## My Context (for the AI scoring prompt)

- **Name:** Ahmed Pervez
- **Role:** Senior Full-Stack Engineer at Sorbet — a fintech building multi-currency payment rails
- **Stack at work:** NestJS, PostgreSQL, Prisma, Bridge/Due Network integrations, ACH/SEPA/SWIFT/crypto settlement
- **Goal:** Grow LinkedIn presence as a builder voice in stablecoin and payment infrastructure, MENA-focused
- **Content pillars:**
  1. `infrastructure` — how stablecoin and payment rails actually work under the hood
  2. `mena` — MENA fintech and stablecoin adoption (UAE, Saudi, Egypt, Pakistan, etc.)
  3. `commentary` — builder-perspective reactions to news, launches, regulatory shifts
- **Does NOT want to post about:** generic crypto price action, NFTs, memecoins, surface-level "X partners with Y" announcements without infrastructure depth, US politics, celebrity crypto news

---

## Tech Stack

- **Runtime:** Node.js (ES modules, `"type": "module"` in package.json)
- **AI model:** Kimi K2 via Moonshot API (`kimi-k2-0905-preview`)
  - Endpoint: `https://api.moonshot.ai/v1/chat/completions`
  - Auth: `Authorization: Bearer YOUR_KEY` header
  - OpenAI-compatible API format
- **Output:** Notion database via `@notionhq/client`
- **RSS parsing:** `rss-parser`
- **Config:** `dotenv` reading from `.env` file

### Dependencies
```json
{
  "rss-parser": "latest",
  "@notionhq/client": "latest",
  "dotenv": "latest"
}
```
No other dependencies. No TypeScript. Plain Node.js ES modules.

---

## Project Structure

```
fintech-briefing/
├── briefing.js          # main entry point — the only script needed
├── .env                 # secrets (gitignored)
├── .env.example         # template committed to repo
├── .gitignore
├── package.json
└── README.md
```

---

## Environment Variables

```bash
# .env
MOONSHOT_API_KEY=sk-...        # Moonshot/Kimi API key
NOTION_TOKEN=secret_...        # Notion integration token
NOTION_DB_ID=abc123...         # Notion database ID (from database URL)
MIN_SCORE=7                    # Only save items scoring >= this (default: 7)
MAX_ITEMS=60                   # Max items to score per run (default: 60)
```

---

## RSS Sources

Fetch from ALL of these. Skip any that fail (log the error, continue):

```javascript
const RSS_SOURCES = [
  { name: 'CoinDesk',         url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { name: 'DL News',          url: 'https://www.dlnews.com/arc/outboundfeeds/rss/' },
  { name: 'Wamda',            url: 'https://www.wamda.com/feed' },
  { name: 'Decrypt',          url: 'https://decrypt.co/feed' },
  { name: 'CoinTelegraph',    url: 'https://cointelegraph.com/rss' },
  { name: 'Finextra',         url: 'https://www.finextra.com/rss/headlines.aspx' },
  { name: 'MENAbytes',        url: 'https://www.menabytes.com/feed/' },
  { name: 'Protos',           url: 'https://protos.com/feed/' },
  { name: 'Circle Blog',      url: 'https://www.circle.com/blog/rss.xml' },
  { name: 'Stripe Blog',      url: 'https://stripe.com/blog/feed.rss' },
  { name: 'Modern Treasury',  url: 'https://www.moderntreasury.com/journal/rss.xml' },
  { name: 'a16z crypto',      url: 'https://a16zcrypto.com/feed/' },
  { name: 'Fintech Brainfood',url: 'https://fintechbrainfood.substack.com/feed' },
  { name: 'r/stablecoin',     url: 'https://www.reddit.com/r/stablecoin/.rss' },
  { name: 'r/fintech',        url: 'https://www.reddit.com/r/fintech/.rss' },
  { name: 'HN: fintech',      url: 'https://hnrss.org/newest?q=stablecoin+OR+USDC+OR+payment+rails' },
];
```

Per source: fetch max 15 most recent items. Strip HTML from summaries. Clip summaries to 500 chars.

Use this User-Agent to avoid 403s:
```
Mozilla/5.0 (compatible; FintechBriefingBot/1.0)
```

Per-source timeout: 10 seconds. If a source times out or returns a non-200, log it and move on.

---

## Deduplication

Before scoring, deduplicate items by URL. If the same URL appears from multiple sources, keep only the first occurrence.

Also implement **seen URL persistence**: 
- Store seen URLs in a local file `seen_urls.json` (array of URL strings)
- Before scoring any item, check if its URL is already in `seen_urls.json`
- If yes, skip it (don't score, don't save)
- After the run, append all scored URLs (regardless of score) to `seen_urls.json`
- Cap `seen_urls.json` at 2000 URLs (remove oldest entries beyond that)
- This prevents re-scoring the same article on subsequent runs

---

## Kimi Scoring

For each item (after dedup), call the Moonshot API:

### Request format
```javascript
{
  model: "kimi-k2-0905-preview",
  temperature: 0.3,
  max_tokens: 600,
  response_format: { type: "json_object" },
  messages: [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `Score this item:\n\nTitle: ${title}\nSource: ${source}\nURL: ${url}\nSummary: ${summary}` }
  ]
}
```

### System prompt
```
You are a content scout for Ahmed, a senior fintech engineer building a LinkedIn presence as a builder voice in stablecoin and payment infrastructure, with a MENA focus.

His positioning: senior engineer at Sorbet (multi-currency rails, Bridge/Due Network integrations, ACH/SEPA/SWIFT/crypto settlement).

His content pillars:
1. infrastructure — deep dives on how stablecoin and payment rails actually work
2. mena — MENA fintech and stablecoin adoption (UAE, Saudi, Egypt, Pakistan, etc.)
3. commentary — builder-perspective reactions to news, launches, regulatory shifts

He does NOT want to post about: generic crypto price action, NFTs, memecoins, surface-level "X partners with Y" announcements without infrastructure depth, US politics, or celebrity crypto news.

Score each item 1-10 on post-worthiness for Ahmed's LinkedIn. Be strict — most items should score 3-6. Reserve 8+ for genuinely strong material with real infrastructure depth or MENA relevance.

Return ONLY valid JSON, no markdown fences, no explanation:
{
  "score": <integer 1-10>,
  "pillar": "infrastructure" | "mena" | "commentary" | "none",
  "relevance_reason": "<one sentence on why it matters or does not>",
  "suggested_angle": "<one or two sentences on the specific take Ahmed could bring that 90% of commentators won't>",
  "format": "Deconstruction" | "Contrarian" | "News Reaction" | "MENA Spotlight" | "Lesson" | "List" | "Schema",
  "draft_hook": "<one or two line LinkedIn hook that works before the see more cut>",
  "verification_needed": "<comma separated list of claims to verify, or none>"
}
```

### Important implementation details
- Build the request body as a JavaScript object and use `JSON.stringify()` — never template-interpolate dynamic values directly into a JSON string. This avoids breakage on titles with curly quotes, apostrophes, etc.
- Strip curly/smart quotes from titles before passing them: replace `\u2018\u2019\u201C\u201D` with standard quotes
- Add a 300ms delay between API calls to avoid rate limiting
- If the API returns an error or the response isn't parseable JSON, log it and continue — don't crash the whole run
- Strip any markdown code fences from the response before parsing (in case the model wraps in ```json)

---

## Notion Integration

Save items with score >= MIN_SCORE to the Notion database.

### Required database properties (exact names, exact types)

| Property Name | Notion Type |
|---|---|
| Title | title |
| Source | rich_text |
| URL | url |
| Score | number |
| Pillar | select |
| Format | select |
| Relevance Reason | rich_text |
| Suggested Angle | rich_text |
| Draft Hook | rich_text |
| Verification Needed | rich_text |
| Status | select |
| Date Added | date |

### Select option values
- **Pillar:** `infrastructure`, `mena`, `commentary`, `none`
- **Format:** `Deconstruction`, `Contrarian`, `News Reaction`, `MENA Spotlight`, `Lesson`, `List`, `Schema`
- **Status:** always set to `New` when creating

### Notes
- Clip all text fields to 2000 chars max (Notion limit)
- If URL is empty string, set it to `null` (Notion rejects empty URL strings)
- Date Added should be the current ISO timestamp

---

## Terminal Output

The script should print clear, readable progress so I can watch it run. Here's the exact format to follow:

```
🔍 Fintech Morning Briefing — May 21, 2026
──────────────────────────────────────────

📡 Fetching RSS feeds...
  Fetching CoinDesk...        15 items
  Fetching DL News...         15 items
  Fetching Wamda...           FAILED (timeout)
  Fetching Decrypt...         12 items
  ...

  Total collected:  147 items
  After dedup:       95 items (52 already seen, skipping)
  Scoring:           60 items (capped at MAX_ITEMS=60)

──────────────────────────────────────────
🤖 Scoring with Kimi K2...

  [  1/60] Circle launches USDC on new chain...              → 8 ✅  saved
  [  2/60] Mark Cuban sells Bitcoin...                       → 2 ⬇  skip
  [  3/60] UAE VARA issues stablecoin license...             → 9 ✅  saved
  [  4/60] Top 10 crypto prices this week...                 → 1 ⬇  skip
  ...

──────────────────────────────────────────
✅ Run complete

  Scored:   60 items
  Saved:    8 items to Notion  (score ≥ 7)
  Skipped:  52 items
  Errors:   0 items

📋 Today's picks (sorted by score):

  1. [9/10] UAE VARA issues stablecoin license to Rain
     Pillar:  mena | Format: MENA Spotlight
     Angle:   First explicit stablecoin license in MENA...
     Hook:    The UAE just did what no other MENA regulator has dared to...
     URL:     https://...

  2. [8/10] Circle launches USDC on new chain
     Pillar:  infrastructure | Format: News Reaction
     Angle:   What this means for builders integrating USDC today...
     Hook:    Circle just expanded USDC to X. Here's what changes for builders...
     URL:     https://...

  → Open Notion to see full details and start drafting.
```

Pad item titles to consistent width. Use emoji sparingly — just the ones shown above. Keep error messages concise.

---

## Error Handling Rules

| Situation | Behavior |
|---|---|
| RSS source fails | Log `FAILED (reason)`, continue to next source |
| Kimi API returns non-200 | Log error with status code, skip item, continue |
| Kimi returns unparseable JSON | Log parse error, skip item, continue |
| Notion save fails | Log error with property name if available, skip item, continue |
| `seen_urls.json` missing | Create it fresh as empty array, continue |
| Zero items after dedup | Print message, exit 0 gracefully |
| Missing .env vars | Print which vars are missing, exit 1 with clear message |

Never crash the entire run because of a single item failure.

---

## package.json scripts

```json
{
  "scripts": {
    "start": "node briefing.js",
    "briefing": "node briefing.js"
  }
}
```

So I can run it as either `node briefing.js` or `npm start`.

---

## .gitignore

```
node_modules/
.env
seen_urls.json
```

---

## .env.example

```bash
# Moonshot (Kimi) API key
# Get it: https://platform.moonshot.ai/console/api-keys
MOONSHOT_API_KEY=sk-your-key-here

# Notion integration token
# Get it: https://www.notion.so/profile/integrations
NOTION_TOKEN=secret_your-token-here

# Notion database ID (the long ID in your database URL)
NOTION_DB_ID=your-database-id-here

# Scoring threshold — only save items >= this score (1-10)
MIN_SCORE=7

# Max items to score per run — controls API cost
MAX_ITEMS=60
```

---

## README.md

Include a README that covers:
1. What this does (2 sentences)
2. Setup: `npm install`, copy `.env.example` to `.env`, fill in keys
3. How to run: `node briefing.js`
4. Where to get each API key (with URLs)
5. The full list of Notion database properties to create (name + type)
6. How to add more RSS sources
7. How to tune MIN_SCORE and MAX_ITEMS
8. The `seen_urls.json` dedup file — what it does, how to reset it (just delete it)

---

## What NOT to build

- No TypeScript
- No tests
- No web server or HTTP endpoint
- No cron scheduling — I trigger it manually
- No Docker
- No database other than Notion
- No frontend
- No additional AI calls beyond the Kimi scoring (no summarization, no draft writing)
- No config file beyond `.env` — keep it simple

---

## Definition of Done

The script is complete when:

1. `npm install` works cleanly
2. Running with missing `.env` vars prints a clear error and exits 1
3. Running with valid `.env` vars:
   - Fetches all RSS sources (skipping failed ones)
   - Deduplicates by URL
   - Checks against `seen_urls.json` and skips already-seen items
   - Scores each remaining item (up to MAX_ITEMS) with Kimi
   - Saves score >= MIN_SCORE items to Notion with all properties
   - Updates `seen_urls.json` with newly seen URLs
   - Prints the full terminal output as specified
   - Exits 0
4. Running twice in a row: second run scores 0 items (all already seen)
5. A single bad RSS source or bad Kimi response doesn't crash the run