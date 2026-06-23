import fs from "node:fs";
import type { Draft } from "./db";
import type { RetweetRequest } from "./db";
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

export function allowedChatIds(): string[] {
  return readSecretList("telegram_allowed_chat_ids");
}

export function approvalChatId(configured?: string): string | undefined {
  return configured?.trim() || readSecret("telegram_approval_chat_id") || allowedChatIds()[0];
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

export async function sendPublishSuccessMessage(chatId: string, draft: Draft): Promise<void> {
  const token = requireSecret("telegram_bot_token");
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: [
        `Published ${draft.id}`,
        "",
        draft.text,
      ].join("\n"),
    }),
  });
  const json = (await response.json()) as TelegramMessageResponse;
  if (!json.ok) {
    throw new Error(`Telegram send failed: ${json.description ?? response.statusText}`);
  }
}

export async function sendPublishFailureMessage(chatId: string, draft: Draft, reason: string): Promise<void> {
  const token = requireSecret("telegram_bot_token");
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: [
        `Publish failed for ${draft.id}`,
        "",
        `Reason: ${reason.slice(0, 700)}`,
        "",
        "You can retry after checking the browser session or the issue above.",
      ].join("\n"),
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Retry", callback_data: `retry:${draft.id}` },
            { text: "Reject", callback_data: `reject:${draft.id}` },
          ],
        ],
      },
    }),
  });
  const json = (await response.json()) as TelegramMessageResponse;
  if (!json.ok) {
    throw new Error(`Telegram send failed: ${json.description ?? response.statusText}`);
  }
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
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("caption", formatRetweetCandidateCaption(request));
  form.append("photo", new Blob([fs.readFileSync(request.screenshot_path)], { type: "image/png" }), "retweet-candidate.png");
  form.append(
    "reply_markup",
    JSON.stringify({
      inline_keyboard: [
        [
          { text: "Retweet", callback_data: `rt:retweet:${request.id}` },
          { text: "Quote", callback_data: `rt:quote:${request.id}` },
          { text: "Reject", callback_data: `rt:reject:${request.id}` },
        ],
      ],
    }),
  );

  const response = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: "POST",
    body: form,
  });
  const json = (await response.json()) as TelegramMessageResponse;
  if (!json.ok || !json.result) {
    throw new Error(`Telegram send failed: ${json.description ?? response.statusText}`);
  }
  return json.result.message_id;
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
    const response = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
      method: "POST",
      body: form,
    });
    const json = (await response.json()) as TelegramMessageResponse;
    if (!json.ok || !json.result) {
      throw new Error(`Telegram send failed: ${json.description ?? response.statusText}`);
    }
    return json.result.message_id;
  }

  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: formatRetweetQuoteCaption(request, review),
      reply_markup: replyMarkup,
    }),
  });
  const json = (await response.json()) as TelegramMessageResponse;
  if (!json.ok || !json.result) {
    throw new Error(`Telegram send failed: ${json.description ?? response.statusText}`);
  }
  return json.result.message_id;
}

export async function sendRetweetSuccessMessage(chatId: string, request: RetweetRequest): Promise<void> {
  const token = requireSecret("telegram_bot_token");
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: [
        `${request.action === "quote" ? "Quote retweet" : "Retweet"} published ${request.id}`,
        request.tweet_url ? `URL: ${request.tweet_url}` : undefined,
      ]
        .filter(Boolean)
        .join("\n"),
    }),
  });
  const json = (await response.json()) as TelegramMessageResponse;
  if (!json.ok) {
    throw new Error(`Telegram send failed: ${json.description ?? response.statusText}`);
  }
}

export async function sendRetweetFailureMessage(chatId: string, request: RetweetRequest, reason: string): Promise<void> {
  const token = requireSecret("telegram_bot_token");
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: chatId,
      text: [
        `Retweet failed for ${request.id}`,
        request.tweet_url ? `URL: ${request.tweet_url}` : undefined,
        "",
        `Reason: ${reason.slice(0, 700)}`,
      ]
        .filter((line) => line !== undefined)
        .join("\n"),
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Retry", callback_data: `rt:retry:${request.id}` },
            { text: "Reject", callback_data: `rt:reject:${request.id}` },
          ],
        ],
      },
    }),
  });
  const json = (await response.json()) as TelegramMessageResponse;
  if (!json.ok) {
    throw new Error(`Telegram send failed: ${json.description ?? response.statusText}`);
  }
}

export async function sendTelegramText(chatId: string, text: string): Promise<void> {
  const token = requireSecret("telegram_bot_token");
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
  const json = (await response.json()) as TelegramMessageResponse;
  if (!json.ok) {
    throw new Error(`Telegram send failed: ${json.description ?? response.statusText}`);
  }
}
