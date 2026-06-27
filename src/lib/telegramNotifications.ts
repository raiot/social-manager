import {
  claimNextTelegramNotification,
  completeTelegramNotification,
  failTelegramNotification,
  getDraft,
  getRetweetRequest,
  recoverExpiredTelegramNotifications,
  setRetweetTelegramMessage,
  type Draft,
  type RetweetRequest,
  type TelegramNotification,
} from "./db";
import {
  sendPublishFailureMessage,
  sendPublishSuccessMessage,
  sendPublishUncertainMessage,
  sendRetweetCandidateMessage,
  sendRetweetFailureMessage,
  sendRetweetSuccessMessage,
  sendRetweetUncertainMessage,
} from "./telegram";

type DraftWithChat = Draft & { telegram_chat_id: string };
type RetweetRequestWithChat = RetweetRequest & { telegram_chat_id: string };

export interface TelegramNotificationDrainResult {
  recovered: number;
  sent: number;
  requeued: number;
  failed: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requireDraft(notification: TelegramNotification): DraftWithChat {
  const draft = getDraft(notification.entity_id);
  if (!draft) {
    throw new Error(`Draft not found for Telegram notification ${notification.id}.`);
  }
  if (!draft.telegram_chat_id) {
    throw new Error(`Draft ${draft.id} is missing telegram_chat_id for Telegram notification ${notification.id}.`);
  }
  return draft as DraftWithChat;
}

function requireRetweetRequest(notification: TelegramNotification): RetweetRequestWithChat {
  const request = getRetweetRequest(notification.entity_id);
  if (!request) {
    throw new Error(`Retweet request not found for Telegram notification ${notification.id}.`);
  }
  if (!request.telegram_chat_id) {
    throw new Error(`Retweet request ${request.id} is missing telegram_chat_id for Telegram notification ${notification.id}.`);
  }
  return request as RetweetRequestWithChat;
}

async function sendNotification(notification: TelegramNotification): Promise<void> {
  switch (notification.kind) {
    case "draft_publish_success": {
      const draft = requireDraft(notification);
      await sendPublishSuccessMessage(draft.telegram_chat_id, draft);
      return;
    }
    case "draft_publish_failure": {
      const draft = requireDraft(notification);
      await sendPublishFailureMessage(draft.telegram_chat_id, draft, draft.fail_reason ?? "Publish failed.");
      return;
    }
    case "draft_publish_uncertain": {
      const draft = requireDraft(notification);
      await sendPublishUncertainMessage(draft.telegram_chat_id, draft, draft.fail_reason ?? "Publish outcome needs review.");
      return;
    }
    case "retweet_publish_success": {
      const request = requireRetweetRequest(notification);
      await sendRetweetSuccessMessage(request.telegram_chat_id, request);
      return;
    }
    case "retweet_publish_failure": {
      const request = requireRetweetRequest(notification);
      await sendRetweetFailureMessage(request.telegram_chat_id, request, request.fail_reason ?? "Retweet publish failed.");
      return;
    }
    case "retweet_publish_uncertain": {
      const request = requireRetweetRequest(notification);
      await sendRetweetUncertainMessage(request.telegram_chat_id, request, request.fail_reason ?? "Retweet outcome needs review.");
      return;
    }
    case "retweet_candidate": {
      const request = requireRetweetRequest(notification);
      const messageId = await sendRetweetCandidateMessage(request.telegram_chat_id, request);
      setRetweetTelegramMessage(request.id, messageId);
      return;
    }
  }
}

export async function drainTelegramNotifications(workerId: string, leaseMs: number, limit = 3): Promise<TelegramNotificationDrainResult> {
  const recovered = recoverExpiredTelegramNotifications();
  const result: TelegramNotificationDrainResult = {
    recovered: recovered.length,
    sent: 0,
    requeued: 0,
    failed: 0,
  };

  for (let index = 0; index < limit; index += 1) {
    const notification = claimNextTelegramNotification(workerId, leaseMs);
    if (!notification) {
      break;
    }

    try {
      await sendNotification(notification);
      completeTelegramNotification(notification.id);
      result.sent += 1;
    } catch (error) {
      const failure = failTelegramNotification(notification.id, errorMessage(error));
      if (failure.final) {
        result.failed += 1;
      } else {
        result.requeued += 1;
      }
    }
  }

  return result;
}
