import { createDraft, getSetting, isPaused, setDraftTelegramMessage, setSetting } from "../lib/db";
import { generateDraftText } from "../lib/generator";
import { loadConstraints, loadSchedule } from "../lib/config";
import { reviewDraft } from "../lib/review";
import { approvalChatId, sendApprovalMessage } from "../lib/telegram";
import { zonedMinute } from "../lib/time";

async function main(): Promise<void> {
  const schedule = loadSchedule();
  if (!schedule.enabled) {
    return;
  }
  if (isPaused()) {
    return;
  }

  const minute = zonedMinute(new Date(), schedule.timezone);
  const matchingWindow = schedule.windows.find((window) => window.days.includes(minute.day) && window.at.includes(minute.time));
  if (!matchingWindow) {
    return;
  }

  const fireKey = `schedule:${minute.date}:${minute.time}`;
  if (getSetting(fireKey)) {
    return;
  }

  const topics = schedule.topics.length ? schedule.topics : ["automation with human approval"];
  const topicIndex = Number(getSetting("schedule:topic_index") ?? "0") % topics.length;
  const topic = topics[topicIndex] ?? topics[0] ?? "automation with human approval";

  const generated = await generateDraftText({ kind: "post", topic });
  const constraints = loadConstraints();
  const review = reviewDraft({ kind: "post", text: generated.text, topic }, constraints);
  const draft = createDraft({
    kind: "post",
    text: generated.text,
    topic,
    source: `schedule:${generated.source}`,
    risk: review.risk,
    checks: review,
  });

  const chatId = approvalChatId(schedule.approval_chat_id);
  if (!chatId) {
    throw new Error("No Telegram approval chat configured.");
  }

  const messageId = await sendApprovalMessage(chatId, draft, review);
  setDraftTelegramMessage(draft.id, chatId, messageId);
  setSetting(fireKey, draft.id);
  setSetting("schedule:topic_index", String(topicIndex + 1));
  console.log(`scheduled draft ${draft.id} for ${minute.date} ${minute.time}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
