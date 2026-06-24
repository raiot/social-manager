import { chromium, type Page } from "playwright";
import {
  findPublishedRetweetByUrl,
  isPaused,
  listApprovedForPublish,
  listApprovedRetweetsForPublish,
  listRetweetRequests,
  markDraftFailed,
  markDraftPublished,
  markRetweetFailed,
  markRetweetPublished,
  recordEvent,
  reservePostFingerprint,
  screenshotPath,
  setRetweetCandidate,
  setRetweetTelegramMessage,
  type Draft,
  type RetweetRequest,
} from "../lib/db";
import { loadConstraints } from "../lib/config";
import { dataPath } from "../lib/paths";
import {
  sendPublishFailureMessage,
  sendPublishSuccessMessage,
  sendRetweetCandidateMessage,
  sendRetweetFailureMessage,
  sendRetweetSuccessMessage,
} from "../lib/telegram";
import { reviewDraft } from "../lib/review";
import type { AppConstraints } from "../lib/config";

const once = process.argv.includes("--once");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeComposerText(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/g, " ");
}

function composerTextMatches(actual: string, expected: string): boolean {
  return normalizeComposerText(actual) === normalizeComposerText(expected);
}

async function readComposerText(page: Page): Promise<string> {
  const composer = page.locator('div[data-testid="tweetTextarea_0"][role="textbox"]').first();
  return composer.evaluate((element) => (element as HTMLElement).innerText || element.textContent || "");
}

async function clearComposer(page: Page): Promise<void> {
  const composer = page.locator('div[data-testid="tweetTextarea_0"][role="textbox"]').first();
  await composer.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(100);
}

async function fillComposer(page: Page, text: string): Promise<void> {
  const composer = page.locator('div[data-testid="tweetTextarea_0"][role="textbox"]').first();
  await composer.waitFor({ state: "visible", timeout: 60000 });

  const errors: string[] = [];
  const attempts: Array<[string, () => Promise<void>]> = [
    [
      "clipboard",
      async () => {
        await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
        await page.evaluate(async (value) => navigator.clipboard.writeText(value), text);
        await page.keyboard.press("Control+V");
      },
    ],
    [
      "fill",
      async () => {
        await composer.fill(text);
      },
    ],
    [
      "execCommand",
      async () => {
        await composer.click();
        await page.evaluate((value) => document.execCommand("insertText", false, value), text);
      },
    ],
    [
      "insertText",
      async () => {
        await composer.click();
        await page.keyboard.insertText(text);
      },
    ],
  ];

  for (const [name, attempt] of attempts) {
    try {
      await clearComposer(page);
      await attempt();
      await page.waitForTimeout(300);
      const actual = await readComposerText(page);
      if (composerTextMatches(actual, text)) {
        recordEvent(null, "publisher.composer_fill", { method: name, length: Array.from(text).length });
        return;
      }
      errors.push(`${name}: composer text mismatch (${Array.from(actual).length}/${Array.from(text).length} chars)`);
    } catch (error) {
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  throw new Error(`Could not fill X composer with the approved text. ${errors.join(" | ")}`);
}

async function composePost(page: Page, draft: Draft): Promise<void> {
  await page.goto("https://x.com/compose/post", { waitUntil: "domcontentloaded", timeout: 60000 });
  await fillComposer(page, draft.text);
}

async function composeReply(page: Page, draft: Draft): Promise<void> {
  if (!draft.x_target_url) {
    throw new Error("Reply draft is missing x_target_url.");
  }
  await page.goto(draft.x_target_url, { waitUntil: "domcontentloaded", timeout: 60000 });
  const inlineComposer = page.locator('div[data-testid="tweetTextarea_0"][role="textbox"]').first();
  if (!(await inlineComposer.isVisible({ timeout: 10000 }).catch(() => false))) {
    await page.locator('[data-testid="reply"]').first().click({ timeout: 30000 });
  }
  await fillComposer(page, draft.text);
}

async function clickPublish(page: Page, draft: Draft): Promise<void> {
  const testId = draft.kind === "reply" ? "tweetButtonInline" : "tweetButton";
  const button = page.locator(`[data-testid="${testId}"]`).last();
  await button.waitFor({ state: "visible", timeout: 30000 });
  await button.click();
  await page.waitForTimeout(5000);
}

interface TimelineTweet {
  index: number;
  url: string;
  text: string;
  author?: string;
}

type RetweetScoutConfig = AppConstraints["retweets"];

function normalizeTweetUrl(href: string): string | undefined {
  const url = new URL(href, "https://x.com");
  const statusMatch = url.pathname.match(/^\/([^/]+)\/status\/(\d+)/);
  if (!statusMatch) {
    return undefined;
  }
  return `https://x.com/${statusMatch[1]}/status/${statusMatch[2]}`;
}

function normalizeKeywordText(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
}

function matchesRequiredRetweetKeywords(text: string, keywords: string[]): boolean {
  if (keywords.length === 0) {
    return true;
  }
  const normalizedText = normalizeKeywordText(text);
  return keywords.some((keyword) => normalizedText.includes(normalizeKeywordText(keyword)));
}

async function switchToFollowingTimeline(page: Page): Promise<void> {
  await page.goto("https://x.com/home?f=live", { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.waitForTimeout(2000);

  const selectedTabText = await page
    .locator('[role="tab"][aria-selected="true"]')
    .first()
    .innerText({ timeout: 3000 })
    .catch(() => "");
  if (/following|siguiendo/i.test(selectedTabText)) {
    recordEvent(null, "retweet.timeline_selected", { timeline: "following", method: "direct_url" });
    return;
  }

  const candidates = [
    page.getByRole("tab", { name: /following|siguiendo/i }).first(),
    page.locator('a[href*="f=live"]').first(),
    page.locator('[role="tab"]').filter({ hasText: /following|siguiendo/i }).first(),
    page.locator('span').filter({ hasText: /^(Following|Siguiendo)$/i }).first(),
    page.getByText(/^(Following|Siguiendo)$/i).last(),
  ];

  for (const candidate of candidates) {
    if (await candidate.isVisible({ timeout: 5000 }).catch(() => false)) {
      await candidate.click();
      await page.waitForTimeout(2500);
      const activeText = await page
        .locator('[role="tab"][aria-selected="true"]')
        .first()
        .innerText({ timeout: 3000 })
        .catch(() => "");
      if (!activeText || /following|siguiendo/i.test(activeText) || page.url().includes("f=live")) {
        recordEvent(null, "retweet.timeline_selected", { timeline: "following", method: "click" });
        return;
      }
      recordEvent(null, "retweet.timeline_click_rejected", { activeText, url: page.url() });
      continue;
    }
  }

  throw new Error("Could not switch X Home to the Following/Siguiendo timeline even with home?f=live; refusing to scout For You.");
}

async function openRetweetTimeline(page: Page, config: RetweetScoutConfig): Promise<void> {
  if (config.timeline === "following") {
    await switchToFollowingTimeline(page);
  } else {
    await page.goto("https://x.com/home", { waitUntil: "domcontentloaded", timeout: 60000 });
    recordEvent(null, "retweet.timeline_selected", { timeline: "home" });
  }
}

async function collectTimelineTweets(page: Page, config: RetweetScoutConfig): Promise<TimelineTweet[]> {
  await openRetweetTimeline(page, config);
  const articles = page.locator('article[data-testid="tweet"]');
  await articles.first().waitFor({ state: "visible", timeout: 60000 });

  for (let attempt = 0; attempt < 3 && (await articles.count()) < config.sample_size; attempt += 1) {
    await page.mouse.wheel(0, 900);
    await page.waitForTimeout(1000);
  }

  const tweets: TimelineTweet[] = [];
  const seen = new Set<string>();
  const count = Math.min(await articles.count(), config.candidate_scan_limit);

  for (let index = 0; index < count; index += 1) {
    const article = articles.nth(index);
    const candidate = await article.evaluate((element) => {
      const links = Array.from(element.querySelectorAll<HTMLAnchorElement>('a[href*="/status/"]'));
      const href = links.map((link) => link.getAttribute("href") ?? "").find(Boolean);
      const text = (element as HTMLElement).innerText || "";
      const lines = text
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      return {
        href,
        text,
        author: lines.slice(0, 2).join(" "),
      };
    });
    if (!candidate.href || !candidate.text.trim() || /promoted|promocionado/i.test(candidate.text)) {
      continue;
    }
    const url = normalizeTweetUrl(candidate.href);
    if (!url || seen.has(url) || findPublishedRetweetByUrl(url)) {
      continue;
    }
    if (!matchesRequiredRetweetKeywords(candidate.text, config.required_keywords)) {
      recordEvent(null, "retweet.candidate_filtered", {
        reason: "missing_required_keyword",
        url,
      });
      continue;
    }
    seen.add(url);
    tweets.push({
      index,
      url,
      text: candidate.text.trim(),
      author: candidate.author || undefined,
    });
    if (tweets.length >= config.sample_size) {
      break;
    }
  }

  return tweets;
}

async function chooseTimelineTweet(page: Page, config: RetweetScoutConfig): Promise<TimelineTweet> {
  const tweets = await collectTimelineTweets(page, config);
  if (tweets.length === 0) {
    const keywordHint = config.required_keywords.length ? " matching the configured PetMed keywords" : "";
    throw new Error(`No eligible ${config.timeline} timeline tweets found${keywordHint}.`);
  }
  const selected = tweets[Math.floor(Math.random() * tweets.length)];
  if (!selected) {
    throw new Error("No eligible timeline tweets found after random selection.");
  }
  return selected;
}

async function clickRetweetMenu(page: Page): Promise<void> {
  const article = page.locator('article[data-testid="tweet"]').first();
  await article.waitFor({ state: "visible", timeout: 60000 });

  const unretweetButton = article.locator('[data-testid="unretweet"]').first();
  if (await unretweetButton.isVisible().catch(() => false)) {
    throw new Error("Tweet appears to be already retweeted; refusing to click the unretweet control.");
  }

  const retweetButton = article.locator('[data-testid="retweet"]').first();
  await retweetButton.waitFor({ state: "visible", timeout: 30000 });
  await retweetButton.click();
  await page.waitForTimeout(500);
}

async function clickSimpleRetweetConfirm(page: Page): Promise<void> {
  const confirm = page.locator('[data-testid="retweetConfirm"]').first();
  if (await confirm.isVisible({ timeout: 5000 }).catch(() => false)) {
    await confirm.click();
    await page.waitForTimeout(4000);
    return;
  }
  await page.getByRole("menuitem", { name: /repost|retweet/i }).first().click({ timeout: 10000 });
  await page.waitForTimeout(4000);
}

async function clickQuoteMenuItem(page: Page): Promise<void> {
  const quoteItem = page.getByRole("menuitem", { name: /quote/i }).first();
  if (await quoteItem.isVisible({ timeout: 5000 }).catch(() => false)) {
    await quoteItem.click();
    return;
  }
  await page.locator('a[href="/compose/post"]').first().click({ timeout: 10000 });
}

async function notifyPublished(draft: Draft): Promise<void> {
  if (!draft.telegram_chat_id) {
    return;
  }
  try {
    await sendPublishSuccessMessage(draft.telegram_chat_id, draft);
  } catch (error) {
    console.error(`telegram publish success notification failed for ${draft.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function notifyPublishFailed(draft: Draft, reason: string): Promise<void> {
  if (!draft.telegram_chat_id) {
    return;
  }
  try {
    await sendPublishFailureMessage(draft.telegram_chat_id, draft, reason);
  } catch (error) {
    console.error(`telegram publish failure notification failed for ${draft.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function notifyRetweetPublished(request: RetweetRequest): Promise<void> {
  if (!request.telegram_chat_id) {
    return;
  }
  try {
    await sendRetweetSuccessMessage(request.telegram_chat_id, request);
  } catch (error) {
    console.error(`telegram retweet success notification failed for ${request.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function notifyRetweetFailed(request: RetweetRequest, reason: string): Promise<void> {
  if (!request.telegram_chat_id) {
    return;
  }
  try {
    await sendRetweetFailureMessage(request.telegram_chat_id, request, reason);
  } catch (error) {
    console.error(`telegram retweet failure notification failed for ${request.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function publishDraft(draft: Draft): Promise<void> {
  const constraints = loadConstraints();
  const publishing = constraints.publishing;

  if (isPaused()) {
    return;
  }

  const duplicate = reservePostFingerprint(draft);
  if (duplicate) {
    throw new Error(
      `Duplicate post blocked. Same normalized text was already reserved by draft ${duplicate.draftId} (${duplicate.status} at ${duplicate.createdAt}).`,
    );
  }

  const context = await chromium.launchPersistentContext(dataPath("browser-profile"), {
    headless: publishing.headless,
    viewport: { width: 1360, height: 900 },
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    if (draft.kind === "reply") {
      await composeReply(page, draft);
    } else {
      await composePost(page, draft);
    }

    const prePath = screenshotPath(draft.id, "pre-publish");
    await page.screenshot({ path: prePath, fullPage: true });
    recordEvent(draft.id, "publisher.pre_publish_screenshot", { path: prePath });

    if (publishing.dry_run || !publishing.publish_enabled) {
      const updated = markDraftPublished(draft.id, "dry_run_complete", { prePublishScreenshot: prePath });
      console.log(`dry-run complete for ${draft.id}: ${prePath}`);
      await notifyPublished(updated);
      return;
    }

    await clickPublish(page, draft);
    const postPath = screenshotPath(draft.id, "post-publish");
    await page.screenshot({ path: postPath, fullPage: true });
    const updated = markDraftPublished(draft.id, "published", { prePublishScreenshot: prePath, postPublishScreenshot: postPath });
    console.log(`published ${draft.id}`);
    await notifyPublished(updated);
  } finally {
    await context.close();
  }
}

async function scoutRetweetRequest(request: RetweetRequest): Promise<void> {
  const constraints = loadConstraints();
  const publishing = constraints.publishing;
  if (isPaused()) {
    return;
  }
  if (!request.telegram_chat_id) {
    throw new Error("Retweet scout request is missing telegram_chat_id.");
  }

  const context = await chromium.launchPersistentContext(dataPath("browser-profile"), {
    headless: publishing.headless,
    viewport: { width: 1360, height: 900 },
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const selected = await chooseTimelineTweet(page, constraints.retweets);
    const screenshot = screenshotPath(request.id, "retweet-candidate");
    await page.locator('article[data-testid="tweet"]').nth(selected.index).screenshot({ path: screenshot });
    const updated = setRetweetCandidate(request.id, {
      tweetUrl: selected.url,
      tweetText: selected.text,
      author: selected.author,
      screenshotPath: screenshot,
    });
    const messageId = await sendRetweetCandidateMessage(request.telegram_chat_id, updated);
    setRetweetTelegramMessage(updated.id, messageId);
    console.log(`retweet candidate ${updated.id}: ${selected.url}`);
  } finally {
    await context.close();
  }
}

async function publishRetweetRequest(request: RetweetRequest): Promise<void> {
  const constraints = loadConstraints();
  const publishing = constraints.publishing;
  if (isPaused()) {
    return;
  }
  if (!request.tweet_url) {
    throw new Error("Retweet request is missing tweet_url.");
  }
  if (!request.action) {
    throw new Error("Retweet request is missing action.");
  }
  const duplicate = findPublishedRetweetByUrl(request.tweet_url, request.id);
  if (duplicate) {
    throw new Error(`Duplicate retweet blocked. Tweet was already handled by request ${duplicate.id} (${duplicate.status}).`);
  }
  if (request.action === "quote") {
    const review = reviewDraft({ kind: "post", text: request.quote_text ?? "", topic: "quote retweet" }, constraints);
    if (!request.quote_text?.trim()) {
      throw new Error("Quote retweet is missing quote_text.");
    }
    if (!review.ok) {
      throw new Error(`Quote blocked by constraints: ${review.issues.join(" | ")}`);
    }
  }

  const context = await chromium.launchPersistentContext(dataPath("browser-profile"), {
    headless: publishing.headless,
    viewport: { width: 1360, height: 900 },
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(request.tweet_url, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.locator('article[data-testid="tweet"]').first().waitFor({ state: "visible", timeout: 60000 });

    if (request.action === "quote") {
      await clickRetweetMenu(page);
      await clickQuoteMenuItem(page);
      await fillComposer(page, request.quote_text ?? "");
      const prePath = screenshotPath(request.id, "pre-quote-retweet");
      await page.screenshot({ path: prePath, fullPage: true });
      recordEvent(null, "retweet.pre_quote_screenshot", { requestId: request.id, path: prePath });

      if (publishing.dry_run || !publishing.publish_enabled) {
        const updated = markRetweetPublished(request.id, "dry_run_complete", { prePublishScreenshot: prePath });
        console.log(`dry-run quote retweet complete for ${request.id}: ${prePath}`);
        await notifyRetweetPublished(updated);
        return;
      }

      const button = page.locator('[data-testid="tweetButton"]').last();
      await button.waitFor({ state: "visible", timeout: 30000 });
      await button.click();
      await page.waitForTimeout(5000);
      const postPath = screenshotPath(request.id, "post-quote-retweet");
      await page.screenshot({ path: postPath, fullPage: true });
      const updated = markRetweetPublished(request.id, "published", { prePublishScreenshot: prePath, postPublishScreenshot: postPath });
      console.log(`quote retweeted ${request.id}`);
      await notifyRetweetPublished(updated);
      return;
    }

    const prePath = screenshotPath(request.id, "pre-retweet");
    await page.screenshot({ path: prePath, fullPage: true });
    recordEvent(null, "retweet.pre_retweet_screenshot", { requestId: request.id, path: prePath });

    if (publishing.dry_run || !publishing.publish_enabled) {
      const updated = markRetweetPublished(request.id, "dry_run_complete", { prePublishScreenshot: prePath });
      console.log(`dry-run retweet complete for ${request.id}: ${prePath}`);
      await notifyRetweetPublished(updated);
      return;
    }

    await clickRetweetMenu(page);
    await clickSimpleRetweetConfirm(page);
    const postPath = screenshotPath(request.id, "post-retweet");
    await page.screenshot({ path: postPath, fullPage: true });
    const updated = markRetweetPublished(request.id, "published", { prePublishScreenshot: prePath, postPublishScreenshot: postPath });
    console.log(`retweeted ${request.id}`);
    await notifyRetweetPublished(updated);
  } finally {
    await context.close();
  }
}

async function tick(): Promise<void> {
  const scoutRequests = listRetweetRequests(["scout_requested"], 1);
  for (const request of scoutRequests) {
    try {
      await scoutRetweetRequest(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failedRequest = markRetweetFailed(request.id, message);
      await notifyRetweetFailed(failedRequest, message);
      console.error(`retweet scout failed for ${request.id}: ${message}`);
    }
  }

  const drafts = listApprovedForPublish(1);
  for (const draft of drafts) {
    try {
      await publishDraft(draft);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failedDraft = markDraftFailed(draft.id, message);
      await notifyPublishFailed(failedDraft, message);
      console.error(`publish failed for ${draft.id}: ${message}`);
    }
  }

  const retweetRequests = listApprovedRetweetsForPublish(1);
  for (const request of retweetRequests) {
    try {
      await publishRetweetRequest(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const failedRequest = markRetweetFailed(request.id, message);
      await notifyRetweetFailed(failedRequest, message);
      console.error(`retweet publish failed for ${request.id}: ${message}`);
    }
  }
}

async function main(): Promise<void> {
  do {
    await tick();
    if (!once) {
      await sleep(5000);
    }
  } while (!once);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
