import { Telegraf } from "telegraf";
import {
  approveDraft,
  approveRetweetRequest,
  createDraft,
  createRetweetScoutRequest,
  getDraft,
  getRetweetRequest,
  getSetting,
  isPaused,
  listDrafts,
  listRetweetRequests,
  rejectDraft,
  rejectRetweetRequest,
  retryRetweetScoutRequest,
  setDraftTelegramMessage,
  setRetweetTelegramMessage,
  setSetting,
  updateDraftText,
  updateRetweetQuoteText,
} from "../lib/db";
import { generateDraftText } from "../lib/generator";
import { loadConstraints } from "../lib/config";
import { reviewDraft } from "../lib/review";
import { allowedChatIds, sendApprovalMessage, sendMascotMessage, sendRetweetQuoteApprovalMessage } from "../lib/telegram";
import { requireSecret } from "../lib/secrets";

const token = requireSecret("telegram_bot_token");
const allowedChats = new Set(allowedChatIds());
const bot = new Telegraf(token);
const telegramCommands = [
  { command: "start", description: "Show help and current commands" },
  { command: "status", description: "Show pause, dry-run, publish, and reply mode" },
  { command: "draft", description: "Create a post draft from a topic" },
  { command: "reply", description: "Create a reply draft for an X URL" },
  { command: "queue", description: "List active post/reply drafts" },
  { command: "approve", description: "Approve a draft by full id" },
  { command: "reject", description: "Reject a draft by full id" },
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

function shortId(id: string): string {
  return id.slice(0, 8);
}

function canEditDraft(status: string): boolean {
  return ["pending_approval", "approved", "failed", "dry_run_complete"].includes(status);
}

function canChangeRetweet(status: string): boolean {
  return ["pending_approval", "failed", "dry_run_complete"].includes(status);
}

async function suggestDraft(chat: string, draftId: string, suggestion: string): Promise<void> {
  const draft = getDraft(draftId);
  if (!draft) {
    await sendMascotMessage(chat, "rejected", "Draft not found. Use the full id from the draft card.");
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

  const messageId = await sendApprovalMessage(chat, draft, review);
  setDraftTelegramMessage(draft.id, chat, messageId);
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
  await ctx.reply(
    [
      `Paused: ${isPaused() ? "yes" : "no"}`,
      `Dry run: ${constraints.publishing.dry_run ? "yes" : "no"}`,
      `Publish enabled: ${constraints.publishing.publish_enabled ? "yes" : "no"}`,
      `Replies enabled: ${constraints.publishing.allow_replies ? "yes" : "no"}`,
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
  const drafts = listDrafts(["pending_approval", "approved", "failed", "dry_run_complete"], 12);
  if (!drafts.length) {
    await ctx.reply("No active drafts.");
    return;
  }
  await ctx.reply(
    drafts
      .map((draft) => `${shortId(draft.id)} ${draft.status} ${draft.kind}: ${draft.text.slice(0, 80).replace(/\s+/g, " ")}`)
      .join("\n"),
  );
});

bot.command("retweet_scout", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const request = createRetweetScoutRequest(String(ctx.chat.id));
  await sendMascotMessage(String(ctx.chat.id), "scout", `Retweet scout queued ${request.id}. Publisher will read the latest timeline posts and send a screenshot for approval.`);
});

bot.command("retweets", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const requests = listRetweetRequests(["scout_requested", "pending_approval", "approved", "failed", "dry_run_complete"], 12);
  if (!requests.length) {
    await ctx.reply("No active retweet requests.");
    return;
  }
  await ctx.reply(
    requests
      .map((request) => `${shortId(request.id)} ${request.status} ${request.action ?? "candidate"}: ${(request.tweet_text ?? request.tweet_url ?? "").slice(0, 80).replace(/\s+/g, " ")}`)
      .join("\n"),
  );
});

bot.command("approve", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const id = ctx.message.text.replace(/^\/approve(@\w+)?\s*/i, "").trim();
  const draft = getDraft(id);
  if (!draft) {
    await ctx.reply("Draft not found. Use the full id from the draft card.");
    return;
  }
  const review = reviewDraft({ kind: draft.kind, text: draft.text, topic: draft.topic ?? undefined, xTargetUrl: draft.x_target_url ?? undefined }, loadConstraints());
  if (!review.ok) {
    await ctx.reply(`Blocked by constraints:\n${review.issues.join("\n")}`);
    return;
  }
  approveDraft(draft.id);
  await sendMascotMessage(String(ctx.chat.id), "approved", `Approved ${draft.id}. Publisher will pick it up.`);
});

bot.command("reject", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const id = ctx.message.text.replace(/^\/reject(@\w+)?\s*/i, "").trim();
  const draft = getDraft(id);
  if (!draft) {
    await ctx.reply("Draft not found. Use the full id from the draft card.");
    return;
  }
  rejectDraft(draft.id, "rejected from telegram");
  await sendMascotMessage(String(ctx.chat.id), "rejected", `Rejected ${draft.id}.`);
});

bot.command("retry", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const id = ctx.message.text.replace(/^\/retry(@\w+)?\s*/i, "").trim();
  const draft = getDraft(id);
  if (!draft) {
    await ctx.reply("Draft not found. Use the full id from the draft card.");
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
  approveDraft(draft.id);
  await sendMascotMessage(String(ctx.chat.id), "retry", `Retry queued for ${draft.id}. Publisher will try again now.`);
});

bot.command("edit", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const rest = ctx.message.text.replace(/^\/edit(@\w+)?\s*/i, "").trim();
  const [id, ...textParts] = rest.split(/\s+/);
  const text = textParts.join(" ").trim();
  const draft = id ? getDraft(id) : undefined;
  if (!draft || !text) {
    await ctx.reply("Usage: /edit full_draft_id new text");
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
  const [id, ...suggestionParts] = rest.split(/\s+/);
  if (!id || suggestionParts.length === 0) {
    await ctx.reply("Usage: /suggest full_draft_id topic or angle to expand");
    return;
  }
  await suggestDraft(String(ctx.chat.id), id, suggestionParts.join(" "));
});

bot.command("quote_retweet", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  const rest = ctx.message.text.replace(/^\/quote[-_]retweet(@\w+)?\s*/i, "").trim();
  const [id, ...textParts] = rest.split(/\s+/);
  const text = textParts.join(" ").trim();
  const request = id ? getRetweetRequest(id) : undefined;
  if (!request || !text) {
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
  const draft = getDraft(draftId);
  if (!draft) {
    await ctx.answerCbQuery("Draft not found");
    return;
  }

  if (action === "approve") {
    const review = reviewDraft({ kind: draft.kind, text: draft.text, topic: draft.topic ?? undefined, xTargetUrl: draft.x_target_url ?? undefined }, loadConstraints());
    if (!review.ok) {
      await ctx.answerCbQuery("Blocked");
      await ctx.reply(`Blocked by constraints:\n${review.issues.join("\n")}`);
      return;
    }
    approveDraft(draft.id);
    await ctx.answerCbQuery("Approved");
    await sendMascotMessage(id, "approved", `Approved ${draft.id}. Publisher will pick it up.`);
    return;
  }

  if (action === "reject") {
    rejectDraft(draft.id, "rejected from telegram button");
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
    approveDraft(draft.id);
    await ctx.answerCbQuery("Retry queued");
    await sendMascotMessage(id, "retry", `Retry queued for ${draft.id}. Publisher will try again now.`);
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
  const request = getRetweetRequest(requestId);
  if (!request) {
    await ctx.answerCbQuery("Retweet not found");
    return;
  }

  if (action === "reject") {
    rejectRetweetRequest(request.id, "rejected from telegram button");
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
    approveRetweetRequest(request.id, "retweet");
    await ctx.answerCbQuery("Retweet approved");
    await sendMascotMessage(id, "approved", `Approved retweet ${request.id}. Publisher will pick it up.`);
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
    approveRetweetRequest(request.id, "quote", request.quote_text);
    await ctx.answerCbQuery("Quote approved");
    await sendMascotMessage(id, "approved", `Approved quote retweet ${request.id}. Publisher will pick it up.`);
    return;
  }

  if (action === "retry") {
    if (request.status !== "failed") {
      await ctx.answerCbQuery("Not failed");
      await ctx.reply(`Retweet request ${request.id} is ${request.status}; only failed requests need retry.`);
      return;
    }
    if (!request.action) {
      retryRetweetScoutRequest(request.id);
      await ctx.answerCbQuery("Scout retry queued");
      await sendMascotMessage(id, "scout", `Retweet scout retry queued for ${request.id}. Publisher will read the timeline again.`);
      return;
    }
    approveRetweetRequest(request.id, request.action, request.quote_text ?? undefined);
    await ctx.answerCbQuery("Retry queued");
    await sendMascotMessage(id, "retry", `Retry queued for retweet request ${request.id}. Publisher will try again now.`);
  }
});

bot.on("text", async (ctx) => {
  if (!requireAllowed(ctx)) {
    return;
  }
  if (/^\/retweet-scout(@\w+)?\s*$/i.test(ctx.message.text)) {
    const request = createRetweetScoutRequest(String(ctx.chat.id));
    await sendMascotMessage(String(ctx.chat.id), "scout", `Retweet scout queued ${request.id}. Publisher will read the latest timeline posts and send a screenshot for approval.`);
    return;
  }
  if (/^\/quote-retweet(@\w+)?\s+/i.test(ctx.message.text)) {
    const rest = ctx.message.text.replace(/^\/quote-retweet(@\w+)?\s*/i, "").trim();
    const [requestId, ...textParts] = rest.split(/\s+/);
    const text = textParts.join(" ").trim();
    const request = requestId ? getRetweetRequest(requestId) : undefined;
    if (!request || !text) {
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
    const request = getRetweetRequest(pendingQuoteRetweetId);
    setSetting(`awaiting_quote_retweet:${id}`, "");
    if (!request) {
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
    const draft = getDraft(pendingDraftId);
    if (!draft) {
      setSetting(`awaiting_edit:${id}`, "");
      await ctx.reply("That draft no longer exists.");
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

bot.telegram
  .setMyCommands(telegramCommands)
  .then(() => bot.launch())
  .then(() => {
    console.log("telegram bot started");
    console.log("telegram command menu updated");
  });

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
