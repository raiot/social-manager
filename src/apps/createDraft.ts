import { createDraft, recordEvent, setDraftTelegramMessage } from "../lib/db";
import { generateDraftText } from "../lib/generator";
import { loadConstraints, loadSchedule } from "../lib/config";
import { reviewDraft } from "../lib/review";
import { approvalChatId, sendApprovalMessage } from "../lib/telegram";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const kind = args[0] === "--reply" ? "reply" : "post";
  const xTargetUrl = kind === "reply" ? args[1] : undefined;
  const topic = kind === "reply" ? args.slice(2).join(" ") : args.join(" ");
  const finalTopic = topic.trim() || "automation with human approval";

  const generated = await generateDraftText({ kind, topic: finalTopic, xTargetUrl });
  const constraints = loadConstraints();
  const review = reviewDraft({ kind, text: generated.text, topic: finalTopic, xTargetUrl }, constraints);
  const draft = createDraft({
    kind,
    text: generated.text,
    topic: finalTopic,
    source: generated.source,
    risk: review.risk,
    checks: review,
    xTargetUrl,
  });

  const chatId = approvalChatId(loadSchedule().approval_chat_id);
  if (chatId) {
    try {
      const messageId = await sendApprovalMessage(chatId, draft, review);
      setDraftTelegramMessage(draft.id, chatId, messageId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      recordEvent(draft.id, "draft.approval_delivery_failed", { reason, source: "manual" });
      throw error;
    }
  }

  console.log(`created draft ${draft.id} (${review.ok ? "passed" : "blocked"})`);
  if (review.issues.length) {
    console.log(review.issues.join("\n"));
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
