import { Telegraf } from "telegraf";
import { randomUUID } from "node:crypto";
import {
  approveDraft,
  approveRetweetRequest,
  createDraft,
  createRetweetScoutRequest,
  getDraft,
  getLatestJobForEntity,
  getRetweetRequest,
  getSetting,
  isPaused,
  listDrafts,
  listRetweetRequests,
  recordEvent,
  rejectDraftIfNeeded,
  rejectRetweetRequestIfNeeded,
  retryRetweetScoutRequest,
  setDraftTelegramMessage,
  setRetweetTelegramMessage,
  setSetting,
  telegramNotificationSummary,
  updateDraftText,
  updateRetweetQuoteText,
} from "../lib/db";
import { generateDraftText } from "../lib/generator";
import { loadConstraints } from "../lib/config";
import { reviewDraft } from "../lib/review";
import { allowedChatIds, sendApprovalMessage, sendMascotMessage, sendRetweetQuoteApprovalMessage } from "../lib/telegram";
import { drainTelegramNotifications } from "../lib/telegramNotifications";
import { requireSecret } from "../lib/secrets";
import {
  referenceHash,
  resolveDraftReference,
  resolveRetweetReference,
  shortId,
  splitReferenceAndRemainder,
  type ReferenceResolution,
} from "../lib/draftRefs";
import type { Draft, RetweetRequest } from "../lib/db";

const token = requireSecret("telegram_bot_token");
const allowedChats = new Set(allowedChatIds());
const bot = new Telegraf(token);
const notificationWorkerId = `bot-${process.pid}-${randomUUID().slice(0, 8)}`;
const notificationLeaseMs = 2 * 60 * 1000;
let notificationDrainActive = false;
const telegramCommands = [
  { command: "start", description: "Show help and current commands" },
  { command: "status", description: "Show pause, dry-run, publish, and reply mode" },
  { command: "draft", description: "Create a post draft from a topic" },
  { command: "reply", description: "Create a reply draft for an X URL" },
  { command: "queue", description: "List active post/reply drafts" },
  { command: "approve", description: "Approve a draft by id" },
  { command: "reject", description: "Reject a draft by id" },
  { command: "edit", description: "Edit a draft locally without calling the model" },
  { command: "suggest", description: "Ask the model for a new draft version" },
  { command: "retry", description: "Retry a failed publish" },
  { command: "retweet_scout", description: "Pick a random tweet from the latest 5 timeline posts" },
  { command: "retweets", description: "List active retweet/quote requests" },
  { command: "quote_retweet", description: "Write quote-retweet text locally" },
  { command: "pause", description: "Pause publishing" },
  { command: "resume", description: "Resume publishing" },
];

function chatId(ctx: { chat?: { id: number | string } }): string | undefined {
  return ctx.chat?.id === undefined ? undefined : String(ctx.chat.id);
}

function requireAllowed(ctx: { chat?: { id: number | string }; reply: (text: string) => Promise<unknown> }): boolean {
  const id = chatId(ctx);
  if (!id) {
    return false;
  }
  if (allowedChats.size === 0) {
    void ctx.reply(`This chat is not configured yet. Add this id to .secrets/telegram_allowed_chat_ids: ${id}`);
    return false;
  }
  if (!allowedChats.has(id)) {
    void ctx.reply("This chat is not authorized.");
    return false;
  }
  return true;
}

function canEditDraft(status: string): boolean {
  return ["pending_approval", "approved", "failed", "dry_run_complete"].includes(status);
}

function canChangeRetweet(status: string): boolean {
  return ["pending_approval", "failed", "dry_run_complete"].includes(status);
}

function draftFromResolution(resolution: ReferenceResolution<Draft>): Draft | undefined {
  return resolution.item;
}

function retweetFromResolution(resolution: ReferenceResolution<RetweetRequest>): RetweetRequest | undefined {
  return resolution.item;
}

function recordReferenceMiss(kind: "draft" | "retweet", action: string, resolution: ReferenceResolution<unknown>): void {
  recordEvent(null, `bot.${kind}_reference_miss`, {
    action,
    reason: resolution.reason ?? "unknown",
    referenceHash: referenceHash(resolution.reference),
    referenceLength: resolution.reference?.length ?? 0,
  });
}

function formatActionError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function draftQueueStatus(draft: Draft): string {
  const job = getLatestJobForEntity("publish_draft", draft.id);
  if (!job) {
    return draft.status === "approved" || draft.status === "publishing" ? `${draft.status}/missing_job` : draft.status;
  }
  return `${draft.status}/${job.status}`;
}

function retweetQueueStatus(request: RetweetRequest): string {
  const type = request.status === "scout_requested" || !request.action ? "scout_retweet" : "publish_retweet";
  const job = getLatestJobForEntity(type, request.id) ?? getLatestJobForEntity("publish_retweet", request.id) ?? getLatestJobForEntity("scout_retweet", request.id);
  if (!job) {
    return request.status === "approved" || request.status === "publishing" || request.status === "scout_requested" ? `${request.status}/missing_job` : request.status;
  }
  return `${request.status}/${job.status}`;
}

function activeDraftHint(limit = 5): string {
  const drafts = listDrafts(["pending_approval", "approved", "publishing", "failed", "dry_run_complete", "publish_uncertain"], limit);
  if (drafts.length === 0) {
    return "No active drafts are currently visible in /queue.";
  }
  return `Active drafts: ${drafts.map((draft) => `${shortId(draft.id)} ${draftQueueStatus(draft)} ${draft.kind}`).join(", ")}`;
}

function draftNotFoundMessage(error?: string): string {
  return `${error ?? "Draft not found. Use /queue and choose an active id."}\n\n${activeDraftHint()}`;
}

async function drainPendingTelegramNotifications(): Promise<void> {
  if (notificationDrainActive) {
    return;
  }
  notificationDrainActive = true;
  try {
    const result = await drainTelegramNotifications(notificationWorkerId, notificationLeaseMs, 3);
    if (result.recovered || result.sent || result.requeued || result.failed) {
      recordEvent(null, "telegram_notification.drain", { label: "bot", ...result });
    }
  } catch (error) {
    const reason = formatActionError(error);
    recordEvent(null, "telegram_notification.drain_failed", { label: "bot", reason });
    console.error(`telegram notification drain failed: ${reason}`);
  } finally {
    notificationDrainActive = false;
  }
}

async function approveDraftAndNotify(chat: string, draft: Draft, kind: "approved" | "retry" = "approved"): Promise<void> {
  try {
    const updated = approveDraft(draft.id);
    await sendMascotMessage(chat, kind, `${kind === "retry" ? "Retry queued" : "Approved queued"} ${shortId(updated.id)} (${draftQueueStatus(updated)}). Publisher will pick it up.`);
  } catch (error) {
    const reason = formatActionError(error);
    recordEvent(draft.id, "bot.draft_approve_failed", { reason });
    await sendMascotMessage(chat, "failure", reason);
  }
}

async function approveRetweetAndNotify(
  chat: string,
  request: RetweetRequest,
  action: "retweet" | "quote",
  kind: "approved" | "retry" = "approved",
): Promise<void> {
  try {
    const updated = approveRetweetRequest(request.id, action, request.quote_text ?? undefined);
    await sendMascotMessage(
      chat,
      kind,
      `${kind === "retry" ? "Retry queued" : "Approved queued"} retweet request ${shortId(updated.id)} (${retweetQueueStatus(updated)}). Publisher will pick it up.`,
    );
  } catch (error) {
    const reason = formatActionError(error);
    recordEvent(null, "bot.retweet_approve_failed", { requestId: request.id, reason });
    await sendMascotMessage(chat, "failure", reason);
  }
}

async function suggestDraft(chat: string, draftId: string, suggestion: string): Promise<void> {
  const resolution = resolveDraftReference(draftId);
  const draft = draftFromResolution(resolution);
  if (!draft) {
    recordReferenceMiss("draft", "suggest", resolution);
    await sendMascotMessage(chat, "rejected", draftNotFoundMessage(resolution.error));
    return;
  }
  if (!canEditDraft(draft.status)) {
    await sendMascotMessage(chat, "rejected", `Draft ${draft.id} is ${draft.status} and cannot be suggested on.`);
    return;
  }
  if (!suggestion.trim()) {
    await sendMascotMessage(chat, "suggest", "Send a suggestion, for example: make it warmer and focus on medication reminders.");
    return;
  }

  await sendMascotMessage(chat, "suggest", "Generating a new suggestion with the model. Approval will still be required before publishing.");
  const generated = await generateDraftText({
    kind: draft.kind,
    topic: draft.topic ?? "PetMed social post",
    xTargetUrl: draft.x_target_url ?? undefined,
    previousText: draft.text,
    suggestion,
  });
  const review = reviewDraft(
    { kind: draft.kind, text: generated.text, topic: draft.topic ?? undefined, xTargetUrl: draft.x_target_url ?? undefined },
    loadConstraints(),
  );
  const updated = updateDraftText(draft.id, generated.text, review, review.risk, `suggestion:${generated.source}`);
  await sendDraftCard(chat, updated.id);
}

async function sendDraftCard(chat: string, draftId: string): Promise<void> {
  const draft = getDraft(draftId);
  if (!draft) {
    throw new Error(`Draft not found: ${draftId}`);
  }
  const review = reviewDraft(
    { kind: draft.kind, text: draft.text, topic: draft.topic ?? undefined, xTargetUrl: draft.x_target_url ?? undefined },
    loadConstraints(),
  );
  const messageId = await sendApprovalMessage(chat, draft, review);
  setDraftTelegramMessage(draft.id, chat, messageId);
}

async function sendQuoteRetweetCard(chat: string, requestId: string): Promise<void> {
  const request = getRetweetRequest(requestId);
  if (!request) {
    throw new Error(`Retweet request not found: ${requestId}`);
  }
  const review = reviewDraft({ kind: "post", text: request.quote_text ?? "", topic: "quote retweet" }, loadConstraints());
  const messageId = await sendRetweetQuoteApprovalMessage(chat, request, review);
  setRetweetTelegramMessage(request.id, messageId);
}

async function createAndSendDraft(chat: string, kind: "post" | "reply", topic: string, xTargetUrl?: string): Promise<void> {
  const generated = await generateDraftText({ kind, topic, xTargetUrl });
  const review = reviewDraft({ kind, text: generated.text, topic, xTargetUrl }, loadConstraints());
  const draft = createDraft({
    kind,
    text: generated.text,
    topic,
    source: `telegram:${generated.source}`,
    risk: review.risk,
    checks: review,
    xTargetUrl,
    telegramChatId: chat,
  });

  try {
    const messageId = await sendApprovalMessage(chat, draft, review);
    setDraftTelegramMessage(draft.id, chat, messageId);
  } catch (error) {
    const reason = formatActionError(error);
    recordEvent(draft.id, "draft.approval_delivery_failed", { reason, source: "telegram" });
    throw error;
  }
}

bot.start(async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  await ctx.reply(
    [
      "Social Manager is ready.",
      "",
      "/draft topic - create a post draft",
      "/reply https://x.com/... topic - create a reply draft",
      "/queue - list active drafts",
      "/approve draft_id - approve",
      "/reject draft_id - reject",
      "/edit draft_id new text - edit locally and send back for approval",
      "/suggest draft_id suggestion - ask the model for a new version",
      "/retry draft_id - retry a failed publish",
      "/retweet_scout - manually pick a random tweet from the latest 5 timeline posts",
      "/retweets - list active retweet/quote requests",
      "/quote_retweet retweet_id comment - write quote text locally",
      "/pause and /resume - kill switch",
      "/status - current mode",
    ].join("\n"),
  );
});

bot.command("status", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const constraints = loadConstraints();
  const notifications = telegramNotificationSummary();
  await ctx.reply(
    [
      `Paused: ${isPaused() ? "yes" : "no"}`,
      `Dry run: ${constraints.publishing.dry_run ? "yes" : "no"}`,
      `Publish enabled: ${constraints.publishing.publish_enabled ? "yes" : "no"}`,
      `Replies enabled: ${constraints.publishing.allow_replies ? "yes" : "no"}`,
      `Telegram notifications: queued:${notifications.queued} sending:${notifications.sending} failed:${notifications.failed} expired:${notifications.expired}`,
    ].join("\n"),
  );
});

bot.command("pause", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  setSetting("paused", "true");
  await ctx.reply("Paused. Approved drafts will not be published.");
});

bot.command("resume", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  setSetting("paused", "false");
  await ctx.reply("Resumed.");
});

bot.command("draft", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const topic = ctx.message.text.replace(/^\/draft(@\w+)?\s*/i, "").trim() || "automation with human approval";
  await createAndSendDraft(String(ctx.chat.id), "post", topic);
});

bot.command("reply", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const rest = ctx.message.text.replace(/^\/reply(@\w+)?\s*/i, "").trim();
  const [url, ...topicParts] = rest.split(/\s+/);
  if (!url?.startsWith("https://")) {
    await ctx.reply("Usage: /reply https://x.com/... topic or desired angle");
    return;
  }
  await createAndSendDraft(String(ctx.chat.id), "reply", topicParts.join(" ") || "short reply", url);
});

bot.command("queue", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const drafts = listDrafts(["pending_approval", "approved", "publishing", "failed", "dry_run_complete", "publish_uncertain"], 12);
  if (!drafts.length) {
    await ctx.reply("No active drafts.");
    return;
  }
  await ctx.reply(
    drafts
      .map((draft) => `${shortId(draft.id)} ${draftQueueStatus(draft)} ${draft.kind}: ${draft.text.slice(0, 80).replace(/\s+/g, " ")}`)
      .join("\n"),
  );
});

bot.command("retweet_scout", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const request = createRetweetScoutRequest(String(ctx.chat.id));
  await sendMascotMessage(String(ctx.chat.id), "scout", `Retweet scout queued ${shortId(request.id)} (${retweetQueueStatus(request)}). Publisher will read the latest timeline posts and send a screenshot for approval.`);
});

bot.command("retweets", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const requests = listRetweetRequests(["scout_requested", "pending_approval", "approved", "publishing", "failed", "dry_run_complete", "publish_uncertain"], 12);
  if (!requests.length) {
    await ctx.reply("No active retweet requests.");
    return;
  }
  await ctx.reply(
    requests
      .map((request) => `${shortId(request.id)} ${retweetQueueStatus(request)} ${request.action ?? "candidate"}: ${(request.tweet_text ?? request.tweet_url ?? "").slice(0, 80).replace(/\s+/g, " ")}`)
      .join("\n"),
  );
});

bot.command("approve", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const id = ctx.message.text.replace(/^\/approve(@\w+)?\s*/i, "").trim();
  const resolution = resolveDraftReference(id);
  const draft = draftFromResolution(resolution);
  if (!draft) {
    recordReferenceMiss("draft", "approve_command", resolution);
    await ctx.reply(draftNotFoundMessage(resolution.error));
    return;
  }
  const review = reviewDraft({ kind: draft.kind, text: draft.text, topic: draft.topic ?? undefined, xTargetUrl: draft.x_target_url ?? undefined }, loadConstraints());
  if (!review.ok) {
    await ctx.reply(`Blocked by constraints:\n${review.issues.join("\n")}`);
    return;
  }
  await approveDraftAndNotify(String(ctx.chat.id), draft);
});

bot.command("reject", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const id = ctx.message.text.replace(/^\/reject(@\w+)?\s*/i, "").trim();
  const resolution = resolveDraftReference(id);
  const draft = draftFromResolution(resolution);
  if (!draft) {
    recordReferenceMiss("draft", "reject_command", resolution);
    await ctx.reply(draftNotFoundMessage(resolution.error));
    return;
  }
  const rejection = rejectDraftIfNeeded(draft.id, "rejected from telegram");
  if (!rejection.changed) {
    await ctx.reply(`Draft ${draft.id} is already rejected.`);
    return;
  }
  await sendMascotMessage(String(ctx.chat.id), "rejected", `Rejected ${draft.id}.`);
});

bot.command("retry", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const id = ctx.message.text.replace(/^\/retry(@\w+)?\s*/i, "").trim();
  const resolution = resolveDraftReference(id);
  const draft = draftFromResolution(resolution);
  if (!draft) {
    recordReferenceMiss("draft", "retry_command", resolution);
    await ctx.reply(draftNotFoundMessage(resolution.error));
    return;
  }
  if (draft.status !== "failed") {
    await ctx.reply(`Draft ${draft.id} is ${draft.status}; only failed drafts need retry.`);
    return;
  }
  const review = reviewDraft({ kind: draft.kind, text: draft.text, topic: draft.topic ?? undefined, xTargetUrl: draft.x_target_url ?? undefined }, loadConstraints());
  if (!review.ok) {
    await ctx.reply(`Blocked by constraints:\n${review.issues.join("\n")}`);
    return;
  }
  await approveDraftAndNotify(String(ctx.chat.id), draft, "retry");
});

bot.command("edit", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const rest = ctx.message.text.replace(/^\/edit(@\w+)?\s*/i, "").trim();
  const { reference, remainder: text } = splitReferenceAndRemainder(rest);
  if (!reference || !text) {
    await ctx.reply("Usage: /edit draft_id new text");
    return;
  }
  const resolution = resolveDraftReference(reference);
  const draft = draftFromResolution(resolution);
  if (!draft) {
    recordReferenceMiss("draft", "edit_command", resolution);
    await ctx.reply(draftNotFoundMessage(resolution.error));
    return;
  }
  if (!canEditDraft(draft.status)) {
    await ctx.reply(`Draft ${draft.id} is ${draft.status} and cannot be edited.`);
    return;
  }
  const review = reviewDraft({ kind: draft.kind, text, topic: draft.topic ?? undefined, xTargetUrl: draft.x_target_url ?? undefined }, loadConstraints());
  const updated = updateDraftText(draft.id, text, review, review.risk);
  await sendMascotMessage(String(ctx.chat.id), "edit", "Edited locally. The model API was not called. Approval is required before publishing.");
  await sendDraftCard(String(ctx.chat.id), updated.id);
});

bot.command("suggest", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const rest = ctx.message.text.replace(/^\/suggest(@\w+)?\s*/i, "").trim();
  const { reference, remainder: suggestion } = splitReferenceAndRemainder(rest);
  if (!reference || !suggestion) {
    await ctx.reply("Usage: /suggest draft_id topic or angle to expand");
    return;
  }
  await suggestDraft(String(ctx.chat.id), reference, suggestion);
});

bot.command("quote_retweet", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const rest = ctx.message.text.replace(/^\/quote[-_]retweet(@\w+)?\s*/i, "").trim();
  const { reference, remainder: text } = splitReferenceAndRemainder(rest);
  const resolution = resolveRetweetReference(reference ?? "");
  const request = retweetFromResolution(resolution);
  if (!request || !text) {
    if (!request) {
      recordReferenceMiss("retweet", "quote_retweet_command", resolution);
    }
    await ctx.reply("Usage: /quote-retweet full_retweet_id comment");
    return;
  }
  if (!canChangeRetweet(request.status)) {
    await ctx.reply(`Retweet request ${request.id} is ${request.status} and cannot be changed.`);
    return;
  }
  const review = reviewDraft({ kind: "post", text, topic: "quote retweet" }, loadConstraints());
  const updated = updateRetweetQuoteText(request.id, text);
  await sendMascotMessage(String(ctx.chat.id), "edit", "Quote text saved locally. The model API was not called. Approval is required before publishing.");
  if (!review.ok) {
    await ctx.reply(`Blocked by constraints:\n${review.issues.join("\n")}`);
  }
  await sendQuoteRetweetCard(String(ctx.chat.id), updated.id);
});

bot.action(/^(approve|reject|edit|suggest|retry):(.+)$/, async (ctx) => {
  const id = chatId(ctx);
  if (!id || (allowedChats.size > 0 && !allowedChats.has(id))) {
    await ctx.answerCbQuery("Unauthorized");
    return;
  }
  const [, action, draftId] = ctx.match;
  if (!action || !draftId) {
    await ctx.answerCbQuery("Invalid action");
    return;
  }
  const resolution = resolveDraftReference(draftId);
  const draft = draftFromResolution(resolution);
  if (!draft) {
    recordReferenceMiss("draft", `${action}_callback`, resolution);
    await ctx.answerCbQuery("Draft not found. Use /queue.");
    await ctx.reply(draftNotFoundMessage(resolution.error));
    return;
  }

  if (action === "approve") {
    const review = reviewDraft({ kind: draft.kind, text: draft.text, topic: draft.topic ?? undefined, xTargetUrl: draft.x_target_url ?? undefined }, loadConstraints());
    if (!review.ok) {
      await ctx.answerCbQuery("Blocked");
      await ctx.reply(`Blocked by constraints:\n${review.issues.join("\n")}`);
      return;
    }
    await ctx.answerCbQuery("Processing");
    await approveDraftAndNotify(id, draft);
    return;
  }

  if (action === "reject") {
    const rejection = rejectDraftIfNeeded(draft.id, "rejected from telegram button");
    if (!rejection.changed) {
      await ctx.answerCbQuery("Already rejected");
      return;
    }
    await ctx.answerCbQuery("Rejected");
    await sendMascotMessage(id, "rejected", `Rejected ${draft.id}.`);
    return;
  }

  if (action === "retry") {
    if (draft.status !== "failed") {
      await ctx.answerCbQuery("Not failed");
      await ctx.reply(`Draft ${draft.id} is ${draft.status}; only failed drafts need retry.`);
      return;
    }
    const review = reviewDraft({ kind: draft.kind, text: draft.text, topic: draft.topic ?? undefined, xTargetUrl: draft.x_target_url ?? undefined }, loadConstraints());
    if (!review.ok) {
      await ctx.answerCbQuery("Blocked");
      await ctx.reply(`Blocked by constraints:\n${review.issues.join("\n")}`);
      return;
    }
    await ctx.answerCbQuery("Processing");
    await approveDraftAndNotify(id, draft, "retry");
    return;
  }

  if (!canEditDraft(draft.status)) {
    await ctx.answerCbQuery("Cannot change");
    await ctx.reply(`Draft ${draft.id} is ${draft.status} and cannot be changed.`);
    return;
  }

  if (action === "suggest") {
    setSetting(`awaiting_edit:${id}`, "");
    setSetting(`awaiting_suggest:${id}`, draft.id);
    await ctx.answerCbQuery("Send suggestion");
    await sendMascotMessage(id, "suggest", `Send the topic, angle, or detail you want to expand for ${draft.id}. This will call the model and return a new draft for approval.`);
    return;
  }

  setSetting(`awaiting_suggest:${id}`, "");
  setSetting(`awaiting_edit:${id}`, draft.id);
  await ctx.answerCbQuery("Send the edited text");
  await sendMascotMessage(id, "edit", `Send the replacement text for ${draft.id} as your next message. It will be checked locally and sent back for approval.`);
});

bot.action(/^rt:(retweet|quote|approve_quote|reject|retry):(.+)$/, async (ctx) => {
  const id = chatId(ctx);
  if (!id || (allowedChats.size > 0 && !allowedChats.has(id))) {
    await ctx.answerCbQuery("Unauthorized");
    return;
  }
  const [, action, requestId] = ctx.match;
  if (!action || !requestId) {
    await ctx.answerCbQuery("Invalid action");
    return;
  }
  const resolution = resolveRetweetReference(requestId);
  const request = retweetFromResolution(resolution);
  if (!request) {
    recordReferenceMiss("retweet", `${action}_callback`, resolution);
    await ctx.answerCbQuery("Retweet not found. Use /retweets.");
    await ctx.reply(resolution.error ?? "Retweet request not found. Use /retweets and choose an active id.");
    return;
  }

  if (action === "reject") {
    const rejection = rejectRetweetRequestIfNeeded(request.id, "rejected from telegram button");
    if (!rejection.changed) {
      await ctx.answerCbQuery("Already rejected");
      return;
    }
    await ctx.answerCbQuery("Rejected");
    await sendMascotMessage(id, "rejected", `Rejected retweet request ${request.id}.`);
    return;
  }

  if (action === "quote") {
    if (!canChangeRetweet(request.status)) {
      await ctx.answerCbQuery("Cannot change");
      await ctx.reply(`Retweet request ${request.id} is ${request.status} and cannot be changed.`);
      return;
    }
    setSetting(`awaiting_quote_retweet:${id}`, request.id);
    await ctx.answerCbQuery("Send quote text");
    await sendMascotMessage(id, "edit", `Send the quote text for ${request.id}. It will be checked locally and sent back for approval.`);
    return;
  }

  if (action === "retweet") {
    if (!canChangeRetweet(request.status)) {
      await ctx.answerCbQuery("Cannot approve");
      await ctx.reply(`Retweet request ${request.id} is ${request.status} and cannot be approved.`);
      return;
    }
    await ctx.answerCbQuery("Processing");
    await approveRetweetAndNotify(id, request, "retweet");
    return;
  }

  if (action === "approve_quote") {
    if (!canChangeRetweet(request.status)) {
      await ctx.answerCbQuery("Cannot approve");
      await ctx.reply(`Retweet request ${request.id} is ${request.status} and cannot be approved.`);
      return;
    }
    const review = reviewDraft({ kind: "post", text: request.quote_text ?? "", topic: "quote retweet" }, loadConstraints());
    if (!request.quote_text?.trim()) {
      await ctx.answerCbQuery("Missing quote");
      await ctx.reply("Quote text is empty. Tap Quote and send the comment first.");
      return;
    }
    if (!review.ok) {
      await ctx.answerCbQuery("Blocked");
      await ctx.reply(`Blocked by constraints:\n${review.issues.join("\n")}`);
      return;
    }
    await ctx.answerCbQuery("Processing");
    await approveRetweetAndNotify(id, request, "quote");
    return;
  }

  if (action === "retry") {
    if (request.status !== "failed") {
      await ctx.answerCbQuery("Not failed");
      await ctx.reply(`Retweet request ${request.id} is ${request.status}; only failed requests need retry.`);
      return;
    }
    if (!request.action) {
      const updated = retryRetweetScoutRequest(request.id);
      await ctx.answerCbQuery("Scout retry queued");
      await sendMascotMessage(id, "scout", `Retweet scout retry queued for ${shortId(updated.id)} (${retweetQueueStatus(updated)}). Publisher will read the timeline again.`);
      return;
    }
    await ctx.answerCbQuery("Processing");
    await approveRetweetAndNotify(id, request, request.action, "retry");
  }
});

bot.on("text", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  if (/^\/retweet-scout(@\w+)?\s*$/i.test(ctx.message.text)) {
    const request = createRetweetScoutRequest(String(ctx.chat.id));
    await sendMascotMessage(String(ctx.chat.id), "scout", `Retweet scout queued ${shortId(request.id)} (${retweetQueueStatus(request)}). Publisher will read the latest timeline posts and send a screenshot for approval.`);
    return;
  }
  if (/^\/quote-retweet(@\w+)?\s+/i.test(ctx.message.text)) {
    const rest = ctx.message.text.replace(/^\/quote-retweet(@\w+)?\s*/i, "").trim();
    const { reference, remainder: text } = splitReferenceAndRemainder(rest);
    const resolution = resolveRetweetReference(reference ?? "");
    const request = retweetFromResolution(resolution);
    if (!request || !text) {
      if (!request) {
        recordReferenceMiss("retweet", "quote_retweet_text_command", resolution);
      }
      await ctx.reply("Usage: /quote_retweet full_retweet_id comment");
      return;
    }
    if (!canChangeRetweet(request.status)) {
      await ctx.reply(`Retweet request ${request.id} is ${request.status} and cannot be changed.`);
      return;
    }
    const review = reviewDraft({ kind: "post", text, topic: "quote retweet" }, loadConstraints());
    const updated = updateRetweetQuoteText(request.id, text);
    await sendMascotMessage(String(ctx.chat.id), "edit", "Quote text saved locally. The model API was not called. Approval is required before publishing.");
    if (!review.ok) {
      await ctx.reply(`Blocked by constraints:\n${review.issues.join("\n")}`);
    }
    await sendQuoteRetweetCard(String(ctx.chat.id), updated.id);
    return;
  }
  if (ctx.message.text.startsWith("/")) {
    return;
  }
  const id = String(ctx.chat.id);
  const pendingDraftId = getSetting(`awaiting_edit:${id}`);
  const pendingSuggestDraftId = getSetting(`awaiting_suggest:${id}`);
  const pendingQuoteRetweetId = getSetting(`awaiting_quote_retweet:${id}`);

  if (pendingQuoteRetweetId) {
    const resolution = resolveRetweetReference(pendingQuoteRetweetId);
    const request = retweetFromResolution(resolution);
    setSetting(`awaiting_quote_retweet:${id}`, "");
    if (!request) {
      recordReferenceMiss("retweet", "pending_quote_text", resolution);
      await ctx.reply("That retweet request no longer exists.");
      return;
    }
    if (!canChangeRetweet(request.status)) {
      await ctx.reply(`Retweet request ${request.id} is ${request.status} and cannot be changed.`);
      return;
    }
    const review = reviewDraft({ kind: "post", text: ctx.message.text, topic: "quote retweet" }, loadConstraints());
    const updated = updateRetweetQuoteText(request.id, ctx.message.text);
    await sendMascotMessage(id, "edit", "Quote text saved locally. The model API was not called. Approval is required before publishing.");
    if (!review.ok) {
      await ctx.reply(`Blocked by constraints:\n${review.issues.join("\n")}`);
    }
    await sendQuoteRetweetCard(id, updated.id);
    return;
  }

  if (pendingDraftId) {
    const resolution = resolveDraftReference(pendingDraftId);
    const draft = draftFromResolution(resolution);
    if (!draft) {
      setSetting(`awaiting_edit:${id}`, "");
      recordReferenceMiss("draft", "pending_edit_text", resolution);
      await ctx.reply(draftNotFoundMessage("That draft no longer exists."));
      return;
    }
    if (!canEditDraft(draft.status)) {
      setSetting(`awaiting_edit:${id}`, "");
      await ctx.reply(`Draft ${draft.id} is ${draft.status} and cannot be edited.`);
      return;
    }
    const review = reviewDraft(
      { kind: draft.kind, text: ctx.message.text, topic: draft.topic ?? undefined, xTargetUrl: draft.x_target_url ?? undefined },
      loadConstraints(),
    );
    const updated = updateDraftText(draft.id, ctx.message.text, review, review.risk);
    setSetting(`awaiting_edit:${id}`, "");
    await sendMascotMessage(id, "edit", "Edited locally. The model API was not called. Approval is required before publishing.");
    await sendDraftCard(id, updated.id);
    return;
  }

  if (pendingSuggestDraftId) {
    setSetting(`awaiting_suggest:${id}`, "");
    await suggestDraft(id, pendingSuggestDraftId, ctx.message.text);
  }
});

bot.catch((error) => {
  const reason = error instanceof Error ? error.message : String(error);
  recordEvent(null, "bot.handler_failed", { reason });
  console.error(`telegram bot handler failed: ${reason}`);
});

async function updateCommandMenu(): Promise<void> {
  await Promise.race([
    bot.telegram.setMyCommands(telegramCommands),
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("Timed out updating Telegram command menu")), 10000);
    }),
  ]);
}

async function verifyTelegramApi(): Promise<void> {
  await Promise.race([
    bot.telegram.getMe(),
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("Timed out reaching Telegram Bot API")), 15000);
    }),
  ]);
}

verifyTelegramApi()
  .then(() => {
    void bot.launch().catch((error) => {
      const reason = formatActionError(error);
      recordEvent(null, "bot.polling_failed", { reason });
      console.error(`telegram bot polling failed: ${reason}`);
      process.exit(1);
    });
    console.log("telegram bot started");
    void updateCommandMenu()
      .then(() => {
        console.log("telegram command menu updated");
      })
      .catch((error) => {
        const reason = formatActionError(error);
        recordEvent(null, "bot.command_menu_update_failed", { reason });
        console.error(`telegram command menu update failed: ${reason}`);
      });
    void drainPendingTelegramNotifications();
    setInterval(() => {
      void drainPendingTelegramNotifications();
    }, 10000).unref();
  })
  .catch((error) => {
    const reason = formatActionError(error);
    recordEvent(null, "bot.launch_failed", { reason });
    console.error(`telegram bot startup failed: ${reason}`);
    process.exit(1);
  });

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
