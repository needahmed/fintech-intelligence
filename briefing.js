import 'dotenv/config';
import Parser from 'rss-parser';
import { Client } from '@notionhq/client';
import { readFileSync, writeFileSync, existsSync } from 'fs';

const RSS_SOURCES = [
  { name: 'CoinDesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/' },
  { name: 'DL News', url: 'https://www.dlnews.com/arc/outboundfeeds/rss/' },
  { name: 'Wamda', url: 'https://www.wamda.com/feed' },
  { name: 'Decrypt', url: 'https://decrypt.co/feed' },
  { name: 'CoinTelegraph', url: 'https://cointelegraph.com/rss' },
  { name: 'Finextra', url: 'https://www.finextra.com/rss/headlines.aspx' },
  { name: 'MENAbytes', url: 'https://www.menabytes.com/feed/' },
  { name: 'Protos', url: 'https://protos.com/feed/' },
  { name: 'Circle Blog', url: 'https://www.circle.com/blog/rss.xml' },
  { name: 'Stripe Blog', url: 'https://stripe.com/blog/feed.rss' },
  { name: 'Modern Treasury', url: 'https://www.moderntreasury.com/journal/rss.xml' },
  { name: 'a16z crypto', url: 'https://a16zcrypto.com/feed/' },
  { name: 'Fintech Brainfood', url: 'https://fintechbrainfood.substack.com/feed' },
  { name: 'r/stablecoin', url: 'https://www.reddit.com/r/stablecoin/.rss' },
  { name: 'r/fintech', url: 'https://www.reddit.com/r/fintech/.rss' },
  { name: 'HN: fintech', url: 'https://hnrss.org/newest?q=stablecoin+OR+USDC+OR+payment+rails' },
];

const USER_AGENT = 'Mozilla/5.0 (compatible; FintechBriefingBot/1.0)';
const SEEN_URLS_FILE = 'seen_urls.json';
const SEEN_URLS_CAP = 2000;
const TITLE_PAD = 48;
const MOONSHOT_URL = 'https://api.moonshot.ai/v1/chat/completions';
const MODEL = 'kimi-k2.6';

const SYSTEM_PROMPT = `You are a content scout for Ahmed, a senior fintech engineer building a LinkedIn presence as a builder voice in stablecoin and payment infrastructure, with a MENA focus.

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
}`;

const REQUIRED_ENV = ['MOONSHOT_API_KEY', 'NOTION_TOKEN', 'NOTION_DB_ID'];

function validateEnv() {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    console.error('Missing required environment variables:');
    missing.forEach((key) => console.error(`  - ${key}`));
    console.error('\nCopy .env.example to .env and fill in your keys.');
    process.exit(1);
  }
}

function stripSmartQuotes(text) {
  return text.replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"');
}

function stripHtml(html) {
  if (!html) return '';
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function clip(text, max) {
  if (!text) return '';
  const s = String(text);
  return s.length <= max ? s : s.slice(0, max - 3) + '...';
}

function loadSeenUrls() {
  if (!existsSync(SEEN_URLS_FILE)) return [];
  try {
    const data = JSON.parse(readFileSync(SEEN_URLS_FILE, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function saveSeenUrls(urls) {
  const capped = urls.slice(-SEEN_URLS_CAP);
  writeFileSync(SEEN_URLS_FILE, JSON.stringify(capped, null, 2));
}

function formatDate() {
  return new Date().toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
  });
}

function padTitle(title, width = TITLE_PAD) {
  const t = title.length > width ? title.slice(0, width - 3) + '...' : title;
  return t.padEnd(width);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: controller.signal,
    });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

const parser = new Parser({
  customFields: {
    item: [['content:encoded', 'contentEncoded']],
  },
});

async function fetchRssSource(source) {
  const res = await fetchWithTimeout(source.url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const xml = await res.text();
  const feed = await parser.parseString(xml);
  const items = (feed.items || []).slice(0, 15).map((item) => {
    const rawSummary =
      item.contentSnippet ||
      item.summary ||
      item.content ||
      item.contentEncoded ||
      item.description ||
      '';
    const summary = clip(stripHtml(rawSummary), 500);
    const url = item.link || item.guid || '';
    const title = stripSmartQuotes(item.title || 'Untitled');
    return {
      title,
      url,
      summary,
      source: source.name,
    };
  });
  return items.filter((item) => item.url);
}

async function fetchAllFeeds() {
  console.log('📡 Fetching RSS feeds...');
  const allItems = [];

  for (const source of RSS_SOURCES) {
    const label = `  Fetching ${source.name}...`.padEnd(28);
    try {
      const items = await fetchRssSource(source);
      console.log(`${label}${items.length} items`);
      allItems.push(...items);
    } catch (err) {
      const reason =
        err.name === 'AbortError'
          ? 'timeout'
          : err.message?.includes('HTTP')
            ? err.message.replace('Error: ', '')
            : err.message || 'error';
      console.log(`${label}FAILED (${reason})`);
    }
  }

  return { allItems };
}

function deduplicateItems(items, seenUrls) {
  const seen = new Set(seenUrls);
  const urlSeen = new Set();
  const fresh = [];
  let alreadySeenCount = 0;

  for (const item of items) {
    if (!item.url) continue;
    if (urlSeen.has(item.url)) {
      continue;
    }
    urlSeen.add(item.url);
    if (seen.has(item.url)) {
      alreadySeenCount++;
      continue;
    }
    fresh.push(item);
  }

  return { fresh, alreadySeenCount, totalCollected: items.length };
}

function parseScoreResponse(raw) {
  let text = raw.trim();
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) text = fenceMatch[1].trim();
  return JSON.parse(text);
}

async function scoreItem(item, apiKey) {
  const userContent = `Score this item:\n\nTitle: ${item.title}\nSource: ${item.source}\nURL: ${item.url}\nSummary: ${item.summary}`;

  const body = {
    model: MODEL,
    thinking: { type: 'disabled' }, // instant mode — no reasoning_content eating max_tokens
    max_tokens: 600,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ],
  };

  const res = await fetch(MOONSHOT_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  const data = await res.json();

  if (!res.ok) {
    const apiMsg = data?.error?.message || res.statusText;
    throw new Error(`HTTP ${res.status}: ${apiMsg}`);
  }

  const content = data.choices?.[0]?.message?.content;
  if (!content?.trim()) {
    const reason = data.choices?.[0]?.finish_reason || 'unknown';
    throw new Error(`empty response (finish_reason=${reason})`);
  }

  const parsed = parseScoreResponse(content);
  return {
    score: Number(parsed.score) || 0,
    pillar: parsed.pillar || 'none',
    relevance_reason: parsed.relevance_reason || '',
    suggested_angle: parsed.suggested_angle || '',
    format: parsed.format || 'News Reaction',
    draft_hook: parsed.draft_hook || '',
    verification_needed: parsed.verification_needed || 'none',
  };
}

async function saveToNotion(notion, dbId, item, score) {
  const url = item.url?.trim() ? item.url : null;

  await notion.pages.create({
    parent: { database_id: dbId },
    properties: {
      '': {
        title: [{ text: { content: clip(item.title, 2000) } }],
      },
      Title: {
        rich_text: [{ text: { content: clip(item.title, 2000) } }],
      },
      Source: {
        rich_text: [{ text: { content: clip(item.source, 2000) } }],
      },
      URL: { url },
      Score: { number: score.score },
      Pillar: { select: { name: score.pillar } },
      Format: { select: { name: score.format } },
      'Relevance Reason': {
        rich_text: [{ text: { content: clip(score.relevance_reason, 2000) } }],
      },
      'Suggested Angle': {
        rich_text: [{ text: { content: clip(score.suggested_angle, 2000) } }],
      },
      'Draft Hook': {
        rich_text: [{ text: { content: clip(score.draft_hook, 2000) } }],
      },
      'Verification Needed': {
        rich_text: [{ text: { content: clip(score.verification_needed, 2000) } }],
      },
      Status: { select: { name: 'New' } },
      'Date Added': { date: { start: new Date().toISOString() } },
    },
  });
}

async function main() {
  validateEnv();

  const apiKey = process.env.MOONSHOT_API_KEY;
  const notionToken = process.env.NOTION_TOKEN;
  const dbId = process.env.NOTION_DB_ID;
  const minScore = Number(process.env.MIN_SCORE) || 7;
  const maxItems = Number(process.env.MAX_ITEMS) || 60;

  const notion = new Client({ auth: notionToken });

  console.log(`\n🔍 Fintech Morning Briefing — ${formatDate()}`);
  console.log('──────────────────────────────────────────\n');

  const { allItems } = await fetchAllFeeds();
  const seenUrls = loadSeenUrls();
  const { fresh, alreadySeenCount, totalCollected } = deduplicateItems(allItems, seenUrls);

  const afterDedup = fresh.length;

  console.log(`\n  Total collected:  ${totalCollected} items`);
  console.log(
    `  After dedup:       ${afterDedup} items (${alreadySeenCount} already seen, skipping)`
  );

  if (afterDedup === 0) {
    console.log('\n  No new items to score. All caught up!');
    console.log('\n✅ Run complete\n');
    process.exit(0);
  }

  const toScore = fresh.slice(0, maxItems);
  console.log(`  Scoring:           ${toScore.length} items (capped at MAX_ITEMS=${maxItems})`);

  console.log('\n──────────────────────────────────────────');
  console.log('🤖 Scoring with Kimi K2...\n');

  const scored = [];
  const saved = [];
  let errorCount = 0;
  const newlySeenUrls = [...seenUrls];

  for (let i = 0; i < toScore.length; i++) {
    const item = toScore[i];
    const num = String(i + 1).padStart(3);
    const total = String(toScore.length).padStart(2);
    const titlePad = padTitle(item.title);

    try {
      const result = await scoreItem(item, apiKey);
      newlySeenUrls.push(item.url);

      const entry = { item, result };
      scored.push(entry);

      if (result.score >= minScore) {
        try {
          await saveToNotion(notion, dbId, item, result);
          console.log(
            `  [${num}/${total}] ${titlePad} → ${result.score} ✅  saved`
          );
          saved.push(entry);
        } catch (err) {
          errorCount++;
          const msg = err.body?.message || err.message || 'unknown';
          console.log(
            `  [${num}/${total}] ${titlePad} → ${result.score} ⚠  notion error: ${msg}`
          );
        }
      } else {
        console.log(
          `  [${num}/${total}] ${titlePad} → ${result.score} ⬇  skip`
        );
      }
    } catch (err) {
      errorCount++;
      const msg = err.message || 'error';
      console.log(`  [${num}/${total}] ${titlePad} → ERR (${msg})`);
    }

    if (i < toScore.length - 1) await sleep(300);
  }

  saveSeenUrls(newlySeenUrls);

  const skipped = scored.length - saved.length;

  console.log('\n──────────────────────────────────────────');
  console.log('✅ Run complete\n');
  console.log(`  Scored:   ${scored.length} items`);
  console.log(`  Saved:    ${saved.length} items to Notion  (score ≥ ${minScore})`);
  console.log(`  Skipped:  ${skipped} items`);
  console.log(`  Errors:   ${errorCount} items`);

  if (saved.length > 0) {
    const picks = [...saved].sort((a, b) => b.result.score - a.result.score);
    console.log("\n📋 Today's picks (sorted by score):\n");

    picks.forEach((entry, idx) => {
      const { item, result } = entry;
      console.log(`  ${idx + 1}. [${result.score}/10] ${item.title}`);
      console.log(`     Pillar:  ${result.pillar} | Format: ${result.format}`);
      console.log(`     Angle:   ${clip(result.suggested_angle, 80)}`);
      console.log(`     Hook:    ${clip(result.draft_hook, 80)}`);
      console.log(`     URL:     ${item.url}\n`);
    });
  }

  console.log('  → Open Notion to see full details and start drafting.\n');
}

main().catch((err) => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
