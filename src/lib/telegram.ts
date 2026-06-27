import fs from "node:fs";
import { loadConstraints } from "./config";
import type { Draft } from "./db";
import type { RetweetRequest } from "./db";
import { resolveAppPath } from "./paths";
import type { ReviewResult } from "./review";
import { readSecret, readSecretList, requireSecret } from "./secrets";

interface TelegramMessageResponse {
  ok: boolean;
  result?: {
    message_id: number;
    chat: {
      id: number | string;
    };
  };
  description?: string;
}

interface TelegramReplyMarkup {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
}

export type MascotMessageKind = "success" | "failure" | "approved" | "rejected" | "edit" | "suggest" | "retry" | "scout";

export function allowedChatIds(): string[] {
  return readSecretList("telegram_allowed_chat_ids");
}

export function approvalChatId(configured?: string): string | undefined {
  return configured?.trim() || readSecret("telegram_approval_chat_id") || allowedChatIds()[0];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireTelegramMessageId(json: TelegramMessageResponse, response: Response): number {
  if (!json.ok || !json.result) {
    throw new Error(`Telegram send failed: ${json.description ?? response.statusText}`);
  }
  return json.result.message_id;
}

export function formatDraftMessage(draft: Draft, review: ReviewResult): string {
  const status = review.ok ? "passed" : "blocked";
  const target = draft.kind === "reply" ? `\nTarget: ${draft.x_target_url ?? "missing"}` : "";
  const issues = review.issues.length ? `\n\nIssues:\n${review.issues.map((issue) => `- ${issue}`).join("\n")}` : "";

  return [
    `Draft ${draft.id}`,
    `Kind: ${draft.kind}`,
    `Checks: ${status}`,
    `Length: ${review.checks.length}/${review.checks.maxLength}`,
    target,
    "",
    draft.text,
    issues,
    "",
    "Approve only if this is safe to publish.",
  ]
    .filter(Boolean)
    .join("\n");
}

export async function sendApprovalMessage(chatId: string, draft: Draft, review: ReviewResult): Promise<number> {
  const token = requireSecret("telegram_bot_token");
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: formatDraftMessage(draft, review),
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Approve", callback_data: `approve:${draft.id}` },
            { text: "Edit", callback_data: `edit:${draft.id}` },
            { text: "Suggest", callback_data: `suggest:${draft.id}` },
            { text: "Reject", callback_data: `reject:${draft.id}` },
          ],
        ],
      },
    }),
  });

  const json = (await response.json()) as TelegramMessageResponse;
  if (!json.ok || !json.result) {
    throw new Error(`Telegram send failed: ${json.description ?? response.statusText}`);
  }
  return json.result.message_id;
}

function mascotImagePath(kind: MascotMessageKind): string | undefined {
  const mascot = loadConstraints().bot_mascot;
  if (!mascot.enabled) {
    return undefined;
  }
  const configuredPath = {
    success: mascot.success_image_path,
    failure: mascot.failure_image_path,
    approved: mascot.approved_image_path,
    rejected: mascot.rejected_image_path,
    edit: mascot.edit_image_path,
    suggest: mascot.suggest_image_path,
    retry: mascot.retry_image_path,
    scout: mascot.scout_image_path,
  }[kind];
  const imagePath = resolveAppPath(configuredPath);
  return fs.existsSync(imagePath) ? imagePath : undefined;
}

async function sendTelegramMessage(chatId: string, text: string, replyMarkup?: TelegramReplyMarkup): Promise<number> {
  const token = requireSecret("telegram_bot_token");
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      reply_markup: replyMarkup,
    }),
  });
  const json = (await response.json()) as TelegramMessageResponse;
  return requireTelegramMessageId(json, response);
}

export async function sendMascotMessage(chatId: string, kind: MascotMessageKind, text: string, replyMarkup?: TelegramReplyMarkup): Promise<void> {
  const imagePath = mascotImagePath(kind);
  if (!imagePath) {
    await sendTelegramMessage(chatId, text, replyMarkup);
    return;
  }

  const token = requireSecret("telegram_bot_token");
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("caption", truncateTelegramCaption(text));
  form.append("photo", new Blob([fs.readFileSync(imagePath)], { type: "image/png" }), imagePath.split("/").at(-1) ?? "bot-mascot.png");
  if (replyMarkup) {
    form.append("reply_markup", JSON.stringify(replyMarkup));
  }

  let photoError: unknown;
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: "POST",
      body: form,
    });
    const json = (await response.json()) as TelegramMessageResponse;
    requireTelegramMessageId(json, response);
    return;
  } catch (error) {
    photoError = error;
  }

  try {
    await sendTelegramMessage(chatId, text, replyMarkup);
  } catch (textError) {
    throw new Error(`Telegram send failed; photo: ${errorMessage(photoError)}; text: ${errorMessage(textError)}`);
  }
}

export async function sendPublishSuccessMessage(chatId: string, draft: Draft): Promise<void> {
  await sendMascotMessage(
    chatId,
    "success",
    [
      `Published ${draft.id}`,
      "",
      draft.text,
    ].join("\n"),
  );
}

export async function sendPublishFailureMessage(chatId: string, draft: Draft, reason: string): Promise<void> {
  await sendMascotMessage(
    chatId,
    "failure",
    [
      `Publish failed for ${draft.id}`,
      "",
      `Reason: ${reason.slice(0, 700)}`,
      "",
      "You can retry after checking the browser session or the issue above.",
    ].join("\n"),
    {
      inline_keyboard: [
        [
          { text: "Retry", callback_data: `retry:${draft.id}` },
          { text: "Reject", callback_data: `reject:${draft.id}` },
        ],
      ],
    },
  );
}

export async function sendPublishUncertainMessage(chatId: string, draft: Draft, reason: string): Promise<void> {
  await sendMascotMessage(
    chatId,
    "failure",
    [
      `Publish outcome needs review for ${draft.id}`,
      "",
      `Reason: ${reason.slice(0, 700)}`,
      "",
      "The browser may have clicked Post. Check X manually before retrying to avoid a duplicate.",
    ].join("\n"),
  );
}

function truncateTelegramCaption(text: string, maxLength = 900): string {
  const chars = Array.from(text);
  if (chars.length <= maxLength) {
    return text;
  }
  return `${chars.slice(0, maxLength - 1).join("")}...`;
}

function formatRetweetCandidateCaption(request: RetweetRequest): string {
  return truncateTelegramCaption(
    [
      `Retweet candidate ${request.id}`,
      request.author ? `Author: ${request.author}` : undefined,
      request.tweet_url ? `URL: ${request.tweet_url}` : undefined,
      "",
      request.tweet_text ?? "",
      "",
      "Approve only if this is safe to amplify.",
    ]
      .filter((line) => line !== undefined)
      .join("\n"),
  );
}

function formatRetweetQuoteCaption(request: RetweetRequest, review: ReviewResult): string {
  const issues = review.issues.length ? `\n\nIssues:\n${review.issues.map((issue) => `- ${issue}`).join("\n")}` : "";
  return truncateTelegramCaption(
    [
      `Quote retweet ${request.id}`,
      `Checks: ${review.ok ? "passed" : "blocked"}`,
      `Length: ${review.checks.length}/${review.checks.maxLength}`,
      request.tweet_url ? `URL: ${request.tweet_url}` : undefined,
      "",
      request.quote_text ?? "",
      issues,
      "",
      "Approve only if this quote is safe to publish.",
    ]
      .filter((line) => line !== undefined)
      .join("\n"),
  );
}

export async function sendRetweetCandidateMessage(chatId: string, request: RetweetRequest): Promise<number> {
  const token = requireSecret("telegram_bot_token");
  if (!request.screenshot_path) {
    throw new Error("Retweet request is missing screenshot_path.");
  }
  const caption = formatRetweetCandidateCaption(request);
  const replyMarkup = {
    inline_keyboard: [
      [
        { text: "Retweet", callback_data: `rt:retweet:${request.id}` },
        { text: "Quote", callback_data: `rt:quote:${request.id}` },
        { text: "Reject", callback_data: `rt:reject:${request.id}` },
      ],
    ],
  };
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("caption", caption);
  form.append("photo", new Blob([fs.readFileSync(request.screenshot_path)], { type: "image/png" }), "retweet-candidate.png");
  form.append("reply_markup", JSON.stringify(replyMarkup));

  let photoError: unknown;
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: "POST",
      body: form,
    });
    const json = (await response.json()) as TelegramMessageResponse;
    return requireTelegramMessageId(json, response);
  } catch (error) {
    photoError = error;
  }

  try {
    return await sendTelegramMessage(chatId, caption, replyMarkup);
  } catch (textError) {
    throw new Error(`Telegram send failed; photo: ${errorMessage(photoError)}; text: ${errorMessage(textError)}`);
  }
}

export async function sendRetweetQuoteApprovalMessage(chatId: string, request: RetweetRequest, review: ReviewResult): Promise<number> {
  const token = requireSecret("telegram_bot_token");
  const replyMarkup = {
    inline_keyboard: [
      [
        { text: "Approve Quote", callback_data: `rt:approve_quote:${request.id}` },
        { text: "Edit Quote", callback_data: `rt:quote:${request.id}` },
        { text: "Reject", callback_data: `rt:reject:${request.id}` },
      ],
    ],
  };

  if (request.screenshot_path && fs.existsSync(request.screenshot_path)) {
    const form = new FormData();
    form.append("chat_id", chatId);
    form.append("caption", formatRetweetQuoteCaption(request, review));
    form.append("photo", new Blob([fs.readFileSync(request.screenshot_path)], { type: "image/png" }), "quote-retweet.png");
    form.append("reply_markup", JSON.stringify(replyMarkup));
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
        method: "POST",
        body: form,
      });
      const json = (await response.json()) as TelegramMessageResponse;
      return requireTelegramMessageId(json, response);
    } catch {
      return sendTelegramMessage(chatId, formatRetweetQuoteCaption(request, review), replyMarkup);
    }
  }

  return sendTelegramMessage(chatId, formatRetweetQuoteCaption(request, review), replyMarkup);
}

export async function sendRetweetSuccessMessage(chatId: string, request: RetweetRequest): Promise<void> {
  await sendMascotMessage(
    chatId,
    "success",
    [
      `${request.action === "quote" ? "Quote retweet" : "Retweet"} published ${request.id}`,
      request.tweet_url ? `URL: ${request.tweet_url}` : undefined,
    ]
      .filter(Boolean)
      .join("\n"),
  );
}

export async function sendRetweetFailureMessage(chatId: string, request: RetweetRequest, reason: string): Promise<void> {
  await sendMascotMessage(
    chatId,
    "failure",
    [
      `Retweet failed for ${request.id}`,
      request.tweet_url ? `URL: ${request.tweet_url}` : undefined,
      "",
      `Reason: ${reason.slice(0, 700)}`,
    ]
      .filter((line) => line !== undefined)
      .join("\n"),
    {
      inline_keyboard: [
        [
          { text: "Retry", callback_data: `rt:retry:${request.id}` },
          { text: "Reject", callback_data: `rt:reject:${request.id}` },
        ],
      ],
    },
  );
}

export async function sendRetweetUncertainMessage(chatId: string, request: RetweetRequest, reason: string): Promise<void> {
  await sendMascotMessage(
    chatId,
    "failure",
    [
      `Retweet outcome needs review for ${request.id}`,
      request.tweet_url ? `URL: ${request.tweet_url}` : undefined,
      "",
      `Reason: ${reason.slice(0, 700)}`,
      "",
      "The browser may have clicked the publish control. Check X manually before retrying.",
    ]
      .filter((line) => line !== undefined)
      .join("\n"),
  );
}

export async function sendTelegramText(chatId: string, text: string): Promise<void> {
  await sendTelegramMessage(chatId, text);
}
