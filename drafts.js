import 'dotenv/config';
import { Client } from '@notionhq/client';

const USER_AGENT = 'Mozilla/5.0 (compatible; DraftBot/1.0)';
const MOONSHOT_URL = 'https://api.moonshot.ai/v1/chat/completions';
const MODEL = 'kimi-k2.6';
const ARTICLE_CLIP = 2500;
const NOTION_TEXT_LIMIT = 2000;

const REQUIRED_ENV = ['MOONSHOT_API_KEY', 'NOTION_TOKEN', 'NOTION_DB_ID'];

const SYSTEM_PROMPT = `You are a LinkedIn ghostwriter for Ahmed, a senior fintech engineer at Sorbet.

Ahmed builds multi-currency payment rails (Bridge, Due Network, ACH/SEPA/SWIFT, crypto settlement). He has shipped production systems integrating stablecoin payment providers, designed PostgreSQL+Prisma schemas for invoices/recipients/transactions, built secure KYC and webhook signature verification, and worked with Visa virtual accounts for USD/EUR.

His positioning: a builder voice in stablecoin and payment infrastructure with a MENA focus. Not a thought leader, not a VC, not a marketer. An engineer who has shipped this stuff.

You will generate THREE distinct LinkedIn post drafts based on a source article and a suggested angle. Each draft must:

1. Be 180–280 words (complete posts, not snippets — full text from hook to closing question)
2. Have a hook that works in the first 200 characters (before LinkedIn's "see more" cut)
3. Use short paragraphs, plenty of line breaks (mobile-optimized)
4. Sound like a sharp engineer, not a marketer
5. Avoid: "I'm excited to share," "In today's fast-paced world," "game-changer," "revolutionary," generic LinkedIn corporate-speak, em dashes used as punctuation (use commas, periods, or restructure)
6. NO emojis unless one is genuinely needed (max 1 per post)
7. End with a specific question that invites real comments (not "thoughts?")
8. Where Ahmed makes a technical claim, it must be defensible. If unsure of a fact, frame it as a question rather than a claim.

The THREE drafts must take genuinely different angles:

- **Draft 1 — Technical Deep-Dive:** Lean hard into engineering credibility. Explain the actual mechanism or schema or flow. Use specific terms (settlement, idempotency, webhook signatures, virtual accounts, ACH return windows, etc.). Less opinion, more "here's how this actually works."

- **Draft 2 — Contrarian Take:** Push back on the mainstream narrative. Take a defensible, opinionated stance. Use Ahmed's builder experience as evidence. Strong but not obnoxious.

- **Draft 3 — MENA / Builder Story:** Connect to the MENA market specifically (UAE, Saudi, Egypt, Pakistan, GCC) OR open with a specific builder-perspective story or observation from working in payment infrastructure. This draft should feel the most personal.

Return ONLY valid JSON, no markdown fences, no explanation:
{
  "draft_1": "<full post text, 180-280 words, with newlines preserved as \\n>",
  "draft_2": "<full post text, 180-280 words, with newlines preserved as \\n>",
  "draft_3": "<full post text, 180-280 words, with newlines preserved as \\n>"
}`;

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

function getRichText(prop) {
  if (!prop) return '';
  if (prop.type === 'rich_text') {
    return prop.rich_text.map((t) => t.plain_text).join('');
  }
  if (prop.type === 'title') {
    return prop.title.map((t) => t.plain_text).join('');
  }
  return '';
}

function getSelect(prop) {
  if (!prop || prop.type !== 'select') return '';
  return prop.select?.name || '';
}

function getUrl(prop) {
  if (!prop || prop.type !== 'url') return '';
  return prop.url || '';
}

function getPageTitle(page) {
  const props = page.properties;
  const fromTitle = getRichText(props.Title);
  if (fromTitle) return fromTitle;
  for (const key of Object.keys(props)) {
    if (props[key].type === 'title') {
      return getRichText(props[key]);
    }
  }
  return 'Untitled';
}

function parseNotionPage(page) {
  const props = page.properties;
  return {
    pageId: page.id,
    title: getPageTitle(page),
    url: getUrl(props.URL),
    source: getRichText(props.Source),
    pillar: getSelect(props.Pillar),
    format: getSelect(props.Format),
    relevanceReason: getRichText(props['Relevance Reason']),
    suggestedAngle: getRichText(props['Suggested Angle']),
    draftHook: getRichText(props['Draft Hook']),
  };
}

async function queryDraftingItems(notion, dbId) {
  const items = [];
  let cursor;

  do {
    const response = await notion.databases.query({
      database_id: dbId,
      filter: {
        property: 'Status',
        select: { equals: 'Drafting' },
      },
      start_cursor: cursor,
    });

    for (const page of response.results) {
      items.push(parseNotionPage(page));
    }

    cursor = response.has_more ? response.next_cursor : undefined;
  } while (cursor);

  return items;
}

async function fetchArticleBody(url) {
  if (!url?.trim()) {
    return { ok: false, reason: 'no URL' };
  }

  try {
    const res = await fetchWithTimeout(url.trim(), 10000);
    if (!res.ok) {
      return { ok: false, reason: `HTTP ${res.status}` };
    }
    const html = await res.text();
    const text = clip(stripSmartQuotes(stripHtml(html)), ARTICLE_CLIP);
    return { ok: true, text, chars: text.length };
  } catch (err) {
    const reason =
      err.name === 'AbortError' ? 'timeout' : err.message || 'fetch error';
    return { ok: false, reason };
  }
}

function buildUserMessage(item, articleBody) {
  const articleSection = articleBody
    ? articleBody
    : 'Could not fetch full article — work from the summary and angle above';

  return `Generate 3 LinkedIn drafts for this item:

Title: ${item.title}
Source: ${item.source}
URL: ${item.url}
Pillar: ${item.pillar}
Format suggestion: ${item.format}
Why it matters: ${item.relevanceReason}
Suggested angle: ${item.suggestedAngle}
Hook starter (you can adapt or replace): ${item.draftHook}

Article content:
${articleSection}`;
}

function parseDraftResponse(raw) {
  let text = raw.trim();
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) text = fenceMatch[1].trim();
  const parsed = JSON.parse(text);

  const draft1 = parsed.draft_1 ?? parsed.draft1;
  const draft2 = parsed.draft_2 ?? parsed.draft2;
  const draft3 = parsed.draft_3 ?? parsed.draft3;

  if (!draft1?.trim() || !draft2?.trim() || !draft3?.trim()) {
    throw new Error('missing one or more draft fields');
  }

  return { draft1: String(draft1), draft2: String(draft2), draft3: String(draft3) };
}

function prepareDraftForNotion(text, label, logFn) {
  const s = String(text).trim();
  if (s.length > NOTION_TEXT_LIMIT) {
    logFn(`   ⚠  ${label} exceeded ${NOTION_TEXT_LIMIT} chars, truncating`);
    return s.slice(0, NOTION_TEXT_LIMIT);
  }
  return s;
}

async function generateDrafts(item, articleBody, apiKey) {
  const userContent = stripSmartQuotes(buildUserMessage(item, articleBody));

  const body = {
    model: MODEL,
    thinking: { type: 'disabled' },
    temperature: 0.7,
    max_tokens: 3000,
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

  return parseDraftResponse(content);
}

async function writeDraftsToNotion(notion, item, drafts, logFn) {
  const d1 = prepareDraftForNotion(drafts.draft1, 'Draft 1', logFn);
  const d2 = prepareDraftForNotion(drafts.draft2, 'Draft 2', logFn);
  const d3 = prepareDraftForNotion(drafts.draft3, 'Draft 3', logFn);

  await notion.pages.update({
    page_id: item.pageId,
    properties: {
      'Draft 1': { rich_text: [{ text: { content: d1 } }] },
      'Draft 2': { rich_text: [{ text: { content: d2 } }] },
      'Draft 3': { rich_text: [{ text: { content: d3 } }] },
    },
  });
}

async function sendTelegramMessage(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return false;

  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      disable_web_page_preview: true,
    }),
  });

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    console.warn(`   ⚠  Telegram send failed: ${data.description || res.statusText}`);
    return false;
  }

  return true;
}

async function notifyTelegram(draftedItems) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId || draftedItems.length === 0) return false;

  const count = draftedItems.length;
  const summaryLines = draftedItems.map((item, i) => `${i + 1}. ${item.title}`);
  const summary = `✍️ ${count} LinkedIn draft${count === 1 ? '' : 's'} ready\n\n${summaryLines.join('\n')}\n\nOpen Notion to review the 3 drafts for each.`;

  let sent = await sendTelegramMessage(summary);
  if (!sent) return false;

  for (const item of draftedItems) {
    const detail = `${item.title}\n${item.url || '(no URL)'}`;
    await sendTelegramMessage(detail);
    await sleep(200);
  }

  return true;
}

async function main() {
  validateEnv();

  const apiKey = process.env.MOONSHOT_API_KEY;
  const notionToken = process.env.NOTION_TOKEN;
  const dbId = process.env.NOTION_DB_ID;
  const maxPerRun = Number(process.env.MAX_DRAFTS_PER_RUN) || 5;

  const notion = new Client({ auth: notionToken });

  console.log('\n✍️  Drafting LinkedIn Posts');
  console.log('──────────────────────────────────────────\n');
  console.log('📥 Fetching items with Status = "Drafting"...');

  const allItems = await queryDraftingItems(notion, dbId);

  if (allItems.length === 0) {
    console.log('\nNothing to draft. Flag items in Notion first.\n');
    process.exit(0);
  }

  const items = allItems.slice(0, maxPerRun);
  if (allItems.length > maxPerRun) {
    console.log(
      `   Found ${allItems.length} items (processing ${maxPerRun}, capped at MAX_DRAFTS_PER_RUN)`
    );
  } else {
    console.log(`   Found ${items.length} item${items.length === 1 ? '' : 's'}`);
  }

  console.log('\n──────────────────────────────────────────\n');

  const draftedItems = [];
  let failedCount = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const num = i + 1;
    const total = items.length;

    console.log(`[${num}/${total}] ${item.title}`);

    let articleBody = null;

    const fetchResult = await fetchArticleBody(item.url);
    if (fetchResult.ok) {
      articleBody = fetchResult.text;
      console.log(`   → Fetching article... ${fetchResult.chars} chars`);
    } else {
      const reason = fetchResult.reason || 'unknown';
      console.log(
        `   → Fetching article... FAILED (${reason}, using Notion summary)`
      );
    }

    console.log('   → Generating 3 drafts with Kimi...');
    let drafts;
    try {
      drafts = await generateDrafts(item, articleBody, apiKey);
    } catch (err) {
      failedCount++;
      console.log(`   → Generating 3 drafts with Kimi... FAILED (${err.message})`);
      if (i < items.length - 1) await sleep(500);
      console.log('');
      continue;
    }

    console.log('   → Writing to Notion...');
    try {
      await writeDraftsToNotion(notion, item, drafts, (msg) => console.log(msg));
      console.log('   → Writing to Notion... done');
      draftedItems.push(item);
    } catch (err) {
      failedCount++;
      const msg = err.body?.message || err.message || 'unknown';
      console.log(`   → Writing to Notion... FAILED (${msg})`);
    }

    if (i < items.length - 1) await sleep(500);
    console.log('');
  }

  console.log('──────────────────────────────────────────');
  console.log('✅ Drafts complete\n');
  console.log(`   Items drafted: ${draftedItems.length}`);
  console.log(`   Items failed:  ${failedCount}`);
  console.log('   → Open Notion to review and pick a draft.\n');

  if (draftedItems.length > 0) {
    const telegramSent = await notifyTelegram(draftedItems);
    if (telegramSent) {
      console.log('📲 Telegram notification sent.\n');
    }
  }
}

main().catch((err) => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
