import { chromium, type BrowserContext, type Page } from "playwright";
import { randomUUID } from "node:crypto";
import {
  claimNextJob,
  findPublishedRetweetByUrl,
  claimDraftForPublish,
  claimRetweetRequestForPublish,
  claimRetweetScoutForPublish,
  completeJob,
  enqueueTelegramNotification,
  failJobBeforeClick,
  getDraft,
  getRetweetRequest,
  heartbeatJob,
  isPaused,
  manualReviewJob,
  markJobExternalClickStarted,
  markDraftPublishUncertain,
  markDraftPublished,
  markRetweetPublishUncertain,
  markRetweetPublished,
  recordEvent,
  recoverExpiredJobs,
  reservePostFingerprint,
  setSetting,
  screenshotPath,
  setRetweetCandidate,
  type Draft,
  type Job,
  type RetweetRequest,
  type TelegramNotificationKind,
} from "../lib/db";
import { loadConstraints } from "../lib/config";
import { dataPath } from "../lib/paths";
import { drainTelegramNotifications } from "../lib/telegramNotifications";
import { reviewDraft } from "../lib/review";
import type { AppConstraints } from "../lib/config";

const once = process.argv.includes("--once");
const browserCloseTimeoutMs = 15000;
const publishButtonTimeoutMs = 30000;
const publisherWatchdogMs = 5 * 60 * 1000;
const jobLeaseMs = 10 * 60 * 1000;
const notificationLeaseMs = 2 * 60 * 1000;
const workerId = `publisher-${process.pid}-${randomUUID().slice(0, 8)}`;
let activeTickStartedAt: number | undefined;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

setInterval(() => {
  if (!activeTickStartedAt) {
    return;
  }
  const activeForMs = Date.now() - activeTickStartedAt;
  if (activeForMs < publisherWatchdogMs) {
    return;
  }
  recordEvent(null, "publisher.watchdog_exit", { activeForMs });
  console.error(`publisher watchdog exiting after ${activeForMs}ms in one tick`);
  process.exit(1);
}, 30000).unref();

async function closeBrowserContext(context: BrowserContext, label: string): Promise<void> {
  try {
    await Promise.race([
      context.close(),
      sleep(browserCloseTimeoutMs).then(() => {
        throw new Error(`Timed out after ${browserCloseTimeoutMs}ms`);
      }),
    ]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    recordEvent(null, "publisher.browser_context_close_failed", { label, reason });
    console.error(`browser context close failed after ${label}: ${reason}`);
  }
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

interface PublishButtonCandidate {
  index: number;
  visible: boolean;
  enabled: boolean;
  inDialog: boolean;
  receivesPointerEvents: boolean;
  box: { x: number; y: number; width: number; height: number } | null;
}

async function collectPublishButtonCandidates(page: Page, testId: string): Promise<PublishButtonCandidate[]> {
  const buttons = page.locator(`[data-testid="${testId}"]`);
  const candidates: PublishButtonCandidate[] = [];
  const count = await buttons.count();

  for (let index = 0; index < count; index += 1) {
    const button = buttons.nth(index);
    const [visible, enabled, box] = await Promise.all([
      button.isVisible().catch(() => false),
      button.isEnabled().catch(() => false),
      button.boundingBox().catch(() => null),
    ]);
    const details = await button
      .evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const x = rect.left + rect.width / 2;
        const y = rect.top + rect.height / 2;
        const target = element.ownerDocument.elementFromPoint(x, y);

        return {
          inDialog: Boolean(element.closest('[role="dialog"]')),
          receivesPointerEvents: target === element || Boolean(target && element.contains(target)),
        };
      })
      .catch(() => ({ inDialog: false, receivesPointerEvents: false }));

    candidates.push({
      index,
      visible,
      enabled,
      inDialog: details.inDialog,
      receivesPointerEvents: details.receivesPointerEvents,
      box,
    });
  }

  return candidates;
}

function publishButtonDiagnostics(candidates: PublishButtonCandidate[]): string {
  if (candidates.length === 0) {
    return "no matching buttons";
  }

  return candidates
    .map((candidate) => {
      const box = candidate.box
        ? `${Math.round(candidate.box.x)},${Math.round(candidate.box.y)} ${Math.round(candidate.box.width)}x${Math.round(candidate.box.height)}`
        : "no-box";
      return [
        `#${candidate.index}`,
        `visible=${candidate.visible}`,
        `enabled=${candidate.enabled}`,
        `dialog=${candidate.inDialog}`,
        `hit=${candidate.receivesPointerEvents}`,
        `box=${box}`,
      ].join(" ");
    })
    .join(" | ");
}

async function selectPublishButton(page: Page, testId: string): Promise<number> {
  const deadline = Date.now() + publishButtonTimeoutMs;
  let lastCandidates: PublishButtonCandidate[] = [];

  do {
    lastCandidates = await collectPublishButtonCandidates(page, testId);
    const clickable = lastCandidates.filter((candidate) => candidate.visible && candidate.enabled && candidate.receivesPointerEvents);
    const selected = clickable.find((candidate) => candidate.inDialog) ?? clickable.at(-1);
    if (selected) {
      return selected.index;
    }
    await page.waitForTimeout(500);
  } while (Date.now() < deadline);

  throw new Error(`Could not find a clickable X publish button (${testId}). Candidates: ${publishButtonDiagnostics(lastCandidates)}`);
}

async function clickPublishButton(page: Page, testId: string, beforeClick?: () => void): Promise<void> {
  const buttonIndex = await selectPublishButton(page, testId);
  const button = page.locator(`[data-testid="${testId}"]`).nth(buttonIndex);
  beforeClick?.();
  await button.click({ timeout: publishButtonTimeoutMs });
  await page.waitForTimeout(5000);
}

async function clickPublish(page: Page, draft: Draft, beforeClick?: () => void): Promise<void> {
  const testId = draft.kind === "reply" ? "tweetButtonInline" : "tweetButton";
  await clickPublishButton(page, testId, beforeClick);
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

async function clickSimpleRetweetConfirm(page: Page, beforeClick?: () => void): Promise<void> {
  const confirm = page.locator('[data-testid="retweetConfirm"]').first();
  if (await confirm.isVisible({ timeout: 5000 }).catch(() => false)) {
    beforeClick?.();
    await confirm.click();
    await page.waitForTimeout(4000);
    return;
  }
  beforeClick?.();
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function queueTelegramNotification(kind: TelegramNotificationKind, entityId: string): void {
  try {
    enqueueTelegramNotification(kind, entityId);
  } catch (error) {
    const reason = errorMessage(error);
    recordEvent(kind.startsWith("draft_") ? entityId : null, "telegram_notification.enqueue_failed", { kind, entityId, reason });
    console.error(`telegram notification enqueue failed for ${kind} ${entityId}: ${reason}`);
  }
}

async function publishDraft(draft: Draft, job: Job): Promise<void> {
  const constraints = loadConstraints();
  const publishing = constraints.publishing;
  let externalClickStarted = false;
  let postPath: string | undefined;

  if (isPaused()) {
    throw new Error("Publishing paused after this draft was claimed.");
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
    heartbeatJob(job.id, jobLeaseMs);

    const prePath = screenshotPath(draft.id, "pre-publish");
    await page.screenshot({ path: prePath, fullPage: true });
    recordEvent(draft.id, "publisher.pre_publish_screenshot", { path: prePath });
    heartbeatJob(job.id, jobLeaseMs);

    if (publishing.dry_run || !publishing.publish_enabled) {
      const updated = markDraftPublished(draft.id, "dry_run_complete", { prePublishScreenshot: prePath });
      completeJob(job.id);
      console.log(`dry-run complete for ${draft.id}: ${prePath}`);
      queueTelegramNotification("draft_publish_success", updated.id);
      return;
    }

    const markExternalClick = () => {
      markJobExternalClickStarted(job.id);
      externalClickStarted = true;
    };
    await clickPublish(page, draft, markExternalClick);
    postPath = screenshotPath(draft.id, "post-publish");
    await page.screenshot({ path: postPath, fullPage: true });
    const updated = markDraftPublished(draft.id, "published", { prePublishScreenshot: prePath, postPublishScreenshot: postPath });
    completeJob(job.id);
    console.log(`published ${draft.id}`);
    queueTelegramNotification("draft_publish_success", updated.id);
  } catch (error) {
    if (!externalClickStarted) {
      throw error;
    }
    const message = errorMessage(error);
    const updated = markDraftPublishUncertain(draft.id, message, { postPublishScreenshot: postPath });
    manualReviewJob(job.id, message);
    queueTelegramNotification("draft_publish_uncertain", updated.id);
    console.error(`publish outcome uncertain for ${draft.id}: ${message}`);
  } finally {
    await closeBrowserContext(context, "publishDraft");
  }
}

async function scoutRetweetRequest(request: RetweetRequest, job: Job): Promise<void> {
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
    heartbeatJob(job.id, jobLeaseMs);
    const screenshot = screenshotPath(request.id, "retweet-candidate");
    await page.locator('article[data-testid="tweet"]').nth(selected.index).screenshot({ path: screenshot });
    const updated = setRetweetCandidate(request.id, {
      tweetUrl: selected.url,
      tweetText: selected.text,
      author: selected.author,
      screenshotPath: screenshot,
    });
    enqueueTelegramNotification("retweet_candidate", updated.id);
    completeJob(job.id);
    console.log(`retweet candidate ${updated.id}: ${selected.url}`);
  } finally {
    await closeBrowserContext(context, "scoutRetweetRequest");
  }
}

async function publishRetweetRequest(request: RetweetRequest, job: Job): Promise<void> {
  const constraints = loadConstraints();
  const publishing = constraints.publishing;
  let externalClickStarted = false;
  let postPath: string | undefined;
  if (isPaused()) {
    throw new Error("Publishing paused after this retweet request was claimed.");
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
    heartbeatJob(job.id, jobLeaseMs);

    const markExternalClick = () => {
      markJobExternalClickStarted(job.id);
      externalClickStarted = true;
    };

    if (request.action === "quote") {
      await clickRetweetMenu(page);
      await clickQuoteMenuItem(page);
      await fillComposer(page, request.quote_text ?? "");
      const prePath = screenshotPath(request.id, "pre-quote-retweet");
      await page.screenshot({ path: prePath, fullPage: true });
      recordEvent(null, "retweet.pre_quote_screenshot", { requestId: request.id, path: prePath });

      if (publishing.dry_run || !publishing.publish_enabled) {
        const updated = markRetweetPublished(request.id, "dry_run_complete", { prePublishScreenshot: prePath });
        completeJob(job.id);
        console.log(`dry-run quote retweet complete for ${request.id}: ${prePath}`);
        queueTelegramNotification("retweet_publish_success", updated.id);
        return;
      }

      await clickPublishButton(page, "tweetButton", markExternalClick);
      postPath = screenshotPath(request.id, "post-quote-retweet");
      await page.screenshot({ path: postPath, fullPage: true });
      const updated = markRetweetPublished(request.id, "published", { prePublishScreenshot: prePath, postPublishScreenshot: postPath });
      completeJob(job.id);
      console.log(`quote retweeted ${request.id}`);
      queueTelegramNotification("retweet_publish_success", updated.id);
      return;
    }

    const prePath = screenshotPath(request.id, "pre-retweet");
    await page.screenshot({ path: prePath, fullPage: true });
    recordEvent(null, "retweet.pre_retweet_screenshot", { requestId: request.id, path: prePath });

    if (publishing.dry_run || !publishing.publish_enabled) {
      const updated = markRetweetPublished(request.id, "dry_run_complete", { prePublishScreenshot: prePath });
      completeJob(job.id);
      console.log(`dry-run retweet complete for ${request.id}: ${prePath}`);
      queueTelegramNotification("retweet_publish_success", updated.id);
      return;
    }

    await clickRetweetMenu(page);
    await clickSimpleRetweetConfirm(page, markExternalClick);
    postPath = screenshotPath(request.id, "post-retweet");
    await page.screenshot({ path: postPath, fullPage: true });
    const updated = markRetweetPublished(request.id, "published", { prePublishScreenshot: prePath, postPublishScreenshot: postPath });
    completeJob(job.id);
    console.log(`retweeted ${request.id}`);
    queueTelegramNotification("retweet_publish_success", updated.id);
  } catch (error) {
    if (!externalClickStarted) {
      throw error;
    }
    const message = errorMessage(error);
    const updated = markRetweetPublishUncertain(request.id, message, { postPublishScreenshot: postPath });
    manualReviewJob(job.id, message);
    queueTelegramNotification("retweet_publish_uncertain", updated.id);
    console.error(`retweet outcome uncertain for ${request.id}: ${message}`);
  } finally {
    await closeBrowserContext(context, "publishRetweetRequest");
  }
}

function queueFinalJobFailureNotification(job: Job): void {
  if (job.type === "publish_draft") {
    const draft = getDraft(job.entity_id);
    if (draft) {
      queueTelegramNotification("draft_publish_failure", draft.id);
    }
    return;
  }

  const request = getRetweetRequest(job.entity_id);
  if (request) {
    queueTelegramNotification("retweet_publish_failure", request.id);
  }
}

async function handleSafeJobFailure(job: Job, message: string): Promise<void> {
  try {
    const result = failJobBeforeClick(job.id, message);
    if (result.job.status === "failed") {
      queueFinalJobFailureNotification(result.job);
      console.error(`job failed permanently ${job.id} (${job.type} ${job.entity_id}): ${message}`);
      return;
    }
    if (result.job.status === "queued") {
      console.error(`job requeued ${job.id} (${job.type} ${job.entity_id}): ${message}`);
      return;
    }
    if (result.job.status === "canceled") {
      console.error(`job canceled while running ${job.id} (${job.type} ${job.entity_id}): ${message}`);
      return;
    }
    console.error(`job moved to ${result.job.status} ${job.id} (${job.type} ${job.entity_id}): ${message}`);
  } catch (error) {
    const reason = errorMessage(error);
    recordEvent(job.entity_type === "draft" ? job.entity_id : null, "job.failure_handling_failed", {
      jobId: job.id,
      type: job.type,
      entityId: job.entity_id,
      reason,
      originalReason: message,
    });
    console.error(`job failure handling failed for ${job.id}: ${reason}`);
  }
}

async function processJob(job: Job): Promise<void> {
  if (job.type === "publish_draft") {
    const draft = getDraft(job.entity_id);
    if (!draft) {
      manualReviewJob(job.id, "Draft not found for publish job.");
      return;
    }
    if (draft.status === "published" || draft.status === "dry_run_complete") {
      completeJob(job.id);
      return;
    }
    if (draft.status === "publish_uncertain") {
      manualReviewJob(job.id, "Draft already needs publish review.");
      return;
    }
    const claimedDraft = claimDraftForPublish(draft.id);
    if (!claimedDraft) {
      manualReviewJob(job.id, `Draft is ${draft.status}; expected approved before publishing.`);
      return;
    }
    await publishDraft(claimedDraft, job);
    return;
  }

  const request = getRetweetRequest(job.entity_id);
  if (!request) {
    manualReviewJob(job.id, "Retweet request not found for job.");
    return;
  }

  if (job.type === "scout_retweet") {
    if (request.status === "pending_approval") {
      completeJob(job.id);
      return;
    }
    const claimedRequest = claimRetweetScoutForPublish(request.id);
    if (!claimedRequest) {
      manualReviewJob(job.id, `Retweet request is ${request.status}; expected scout_requested before scouting.`);
      return;
    }
    await scoutRetweetRequest(claimedRequest, job);
    return;
  }

  if (request.status === "published" || request.status === "dry_run_complete") {
    completeJob(job.id);
    return;
  }
  if (request.status === "publish_uncertain") {
    manualReviewJob(job.id, "Retweet request already needs publish review.");
    return;
  }
  const claimedRequest = claimRetweetRequestForPublish(request.id);
  if (!claimedRequest) {
    manualReviewJob(job.id, `Retweet request is ${request.status}; expected approved before publishing.`);
    return;
  }
  await publishRetweetRequest(claimedRequest, job);
}

async function drainPendingTelegramNotifications(label: string): Promise<void> {
  const result = await drainTelegramNotifications(workerId, notificationLeaseMs, 3);
  if (result.recovered || result.sent || result.requeued || result.failed) {
    recordEvent(null, "telegram_notification.drain", { label, ...result });
  }
}

async function tick(): Promise<void> {
  activeTickStartedAt = Date.now();
  setSetting("publisher:last_tick_started_at", new Date(activeTickStartedAt).toISOString());
  try {
    await drainPendingTelegramNotifications("publisher-pre-job");
    const recovered = recoverExpiredJobs();
    if (recovered.length > 0) {
      recordEvent(null, "publisher.jobs_recovered", { count: recovered.length });
    }
    if (isPaused()) {
      return;
    }

    const job = claimNextJob(workerId, jobLeaseMs);
    if (!job) {
      return;
    }

    try {
      await processJob(job);
    } catch (error) {
      const message = errorMessage(error);
      await handleSafeJobFailure(job, message);
    }
    await drainPendingTelegramNotifications("publisher-post-job");
  } finally {
    setSetting("publisher:last_tick_completed_at", new Date().toISOString());
    activeTickStartedAt = undefined;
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
  const message = errorMessage(error);
  recordEvent(null, "publisher.main_failed", { reason: message });
  console.error(`publisher main failed: ${message}`);
  process.exit(1);
});
