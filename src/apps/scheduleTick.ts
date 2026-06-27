import { createDraft, getSetting, isPaused, recordEvent, setDraftTelegramMessage, setSetting } from "../lib/db";
import { generateDraftText } from "../lib/generator";
import { loadConstraints, loadSchedule } from "../lib/config";
import { reviewDraft } from "../lib/review";
import { approvalChatId, sendApprovalMessage } from "../lib/telegram";
import { zonedMinute } from "../lib/time";

const windowGraceMinutes = 10;

function minutesFromTime(time: string): number {
  const [hours = "0", minutes = "0"] = time.split(":");
  return Number(hours) * 60 + Number(minutes);
}

function dueWindowAt(schedule: ReturnType<typeof loadSchedule>, minute: ReturnType<typeof zonedMinute>): string | undefined {
  const currentMinutes = minutesFromTime(minute.time);

  return schedule.windows
    .flatMap((window) =>
      window.days.includes(minute.day)
        ? window.at.map((time) => ({ time, ageMinutes: currentMinutes - minutesFromTime(time) }))
        : [],
    )
    .filter((window) => window.ageMinutes >= 0 && window.ageMinutes <= windowGraceMinutes)
    .sort((a, b) => a.ageMinutes - b.ageMinutes)[0]?.time;
}

async function main(): Promise<void> {
  const schedule = loadSchedule();
  if (!schedule.enabled) {
    return;
  }
  if (isPaused()) {
    return;
  }

  const minute = zonedMinute(new Date(), schedule.timezone);
  const windowAt = dueWindowAt(schedule, minute);
  if (!windowAt) {
    return;
  }

  const fireKey = `schedule:${minute.date}:${windowAt}`;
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

  setSetting(fireKey, draft.id);
  setSetting("schedule:topic_index", String(topicIndex + 1));
  try {
    const messageId = await sendApprovalMessage(chatId, draft, review);
    setDraftTelegramMessage(draft.id, chatId, messageId);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    recordEvent(draft.id, "draft.approval_delivery_failed", { reason, source: "schedule" });
    throw error;
  }
  console.log(`scheduled draft ${draft.id} for ${minute.date} ${windowAt}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
