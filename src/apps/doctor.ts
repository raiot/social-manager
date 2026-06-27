import fs from "node:fs";
import { configPath, dataPath, secretsPath } from "../lib/paths";
import { loadConstraints, loadPersonality, loadSchedule } from "../lib/config";
import { openDb, telegramNotificationSummary } from "../lib/db";
import { readSecret, readSecretList } from "../lib/secrets";

function status(label: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok" : "missing"} ${label}${detail ? ` - ${detail}` : ""}`);
}

function main(): void {
  const constraints = loadConstraints();
  const schedule = loadSchedule();
  const personality = loadPersonality();
  openDb();

  status("config/personality.md", personality.trim().length > 0, configPath("personality.md"));
  status("config/constraints.yml", true, `${constraints.publishing.dry_run ? "dry_run" : "live"} mode`);
  status("config/schedule.yml", true, schedule.enabled ? "enabled" : "disabled");
  status("data directory", fs.existsSync(dataPath()), dataPath());
  status(".secrets directory", fs.existsSync(secretsPath()), secretsPath());
  status("telegram_bot_token", Boolean(readSecret("telegram_bot_token")));
  status("telegram_allowed_chat_ids", readSecretList("telegram_allowed_chat_ids").length > 0);
  status("generation.provider", true, constraints.generation.provider);
  if (constraints.generation.provider === "openai") {
    status("openai_api_key", Boolean(readSecret("openai_api_key")), "required for generation.provider=openai");
  } else if (constraints.generation.provider === "xai") {
    status("xai_api_key", Boolean(readSecret("xai_api_key")), "required for generation.provider=xai");
  } else if (constraints.generation.provider === "gemini") {
    status("gemini_api_key", Boolean(readSecret("gemini_api_key")), "required for generation.provider=gemini");
  } else {
    status("llm api key", true, "not required for generation.provider=fallback");
  }

  const db = openDb();
  const draftStatuses = db
    .prepare("SELECT status, COUNT(*) AS count FROM drafts GROUP BY status ORDER BY status")
    .all() as Array<{ status: string; count: number }>;
  const missingDraftCards = db
    .prepare("SELECT COUNT(*) AS count FROM drafts WHERE status = 'pending_approval' AND telegram_message_id IS NULL")
    .get() as { count: number };
  const uncertainDrafts = db
    .prepare("SELECT COUNT(*) AS count FROM drafts WHERE status = 'publish_uncertain'")
    .get() as { count: number };
  const approvedDrafts = db
    .prepare("SELECT COUNT(*) AS count FROM drafts WHERE status = 'approved'")
    .get() as { count: number };
  const publishingDrafts = db
    .prepare("SELECT COUNT(*) AS count FROM drafts WHERE status = 'publishing'")
    .get() as { count: number };
  const jobStatuses = db
    .prepare("SELECT status, COUNT(*) AS count FROM jobs GROUP BY status ORDER BY status")
    .all() as Array<{ status: string; count: number }>;
  const expiredJobs = db
    .prepare("SELECT COUNT(*) AS count FROM jobs WHERE status = 'running' AND lock_expires_at IS NOT NULL AND lock_expires_at < ?")
    .get(new Date().toISOString()) as { count: number };
  const manualReviewJobs = db
    .prepare("SELECT COUNT(*) AS count FROM jobs WHERE status = 'manual_review'")
    .get() as { count: number };
  const approvedDraftsWithoutJobs = db
    .prepare(`
      SELECT COUNT(*) AS count
      FROM drafts
      WHERE status = 'approved'
        AND NOT EXISTS (
          SELECT 1 FROM jobs
          WHERE jobs.type = 'publish_draft'
            AND jobs.entity_id = drafts.id
            AND jobs.status IN ('queued', 'running')
        )
    `)
    .get() as { count: number };
  const approvedRetweetsWithoutJobs = db
    .prepare(`
      SELECT COUNT(*) AS count
      FROM retweet_requests
      WHERE status = 'approved'
        AND NOT EXISTS (
          SELECT 1 FROM jobs
          WHERE jobs.type = 'publish_retweet'
            AND jobs.entity_id = retweet_requests.id
            AND jobs.status IN ('queued', 'running')
        )
    `)
    .get() as { count: number };
  const scoutRequestsWithoutJobs = db
    .prepare(`
      SELECT COUNT(*) AS count
      FROM retweet_requests
      WHERE status = 'scout_requested'
        AND NOT EXISTS (
          SELECT 1 FROM jobs
          WHERE jobs.type = 'scout_retweet'
            AND jobs.entity_id = retweet_requests.id
            AND jobs.status IN ('queued', 'running')
        )
    `)
    .get() as { count: number };
  const mismatchedActiveJobs = db
    .prepare(`
      SELECT COUNT(*) AS count
      FROM jobs
      LEFT JOIN drafts ON jobs.entity_type = 'draft' AND jobs.entity_id = drafts.id
      LEFT JOIN retweet_requests ON jobs.entity_type = 'retweet_request' AND jobs.entity_id = retweet_requests.id
      WHERE jobs.status IN ('queued', 'running')
        AND (
          (jobs.type = 'publish_draft' AND (drafts.id IS NULL OR drafts.status NOT IN ('approved', 'publishing')))
          OR (jobs.type = 'publish_retweet' AND (retweet_requests.id IS NULL OR retweet_requests.status NOT IN ('approved', 'publishing')))
          OR (jobs.type = 'scout_retweet' AND (retweet_requests.id IS NULL OR retweet_requests.status NOT IN ('scout_requested', 'publishing')))
        )
    `)
    .get() as { count: number };
  const notifications = telegramNotificationSummary();

  status("draft queue", true, draftStatuses.map((row) => `${row.status}:${row.count}`).join(" ") || "empty");
  status("job queue", true, jobStatuses.map((row) => `${row.status}:${row.count}`).join(" ") || "empty");
  status(
    "telegram notifications",
    notifications.queued === 0 && notifications.sending === 0 && notifications.failed === 0 && notifications.expired === 0,
    `queued:${notifications.queued} sending:${notifications.sending} failed:${notifications.failed} expired:${notifications.expired}`,
  );
  status("pending drafts with Telegram cards", missingDraftCards.count === 0, `${missingDraftCards.count} missing message id`);
  status("approved drafts waiting for publisher", approvedDrafts.count === 0, `${approvedDrafts.count} approved`);
  status("approved drafts with jobs", approvedDraftsWithoutJobs.count === 0, `${approvedDraftsWithoutJobs.count} missing job`);
  status("approved retweets with jobs", approvedRetweetsWithoutJobs.count === 0, `${approvedRetweetsWithoutJobs.count} missing job`);
  status("retweet scouts with jobs", scoutRequestsWithoutJobs.count === 0, `${scoutRequestsWithoutJobs.count} missing job`);
  status("publishing drafts in progress", publishingDrafts.count === 0, `${publishingDrafts.count} publishing`);
  status("expired running jobs", expiredJobs.count === 0, `${expiredJobs.count} expired`);
  status("manual review jobs", manualReviewJobs.count === 0, `${manualReviewJobs.count} manual_review`);
  status("active jobs match entities", mismatchedActiveJobs.count === 0, `${mismatchedActiveJobs.count} mismatched`);
  status("publish uncertainty queue", uncertainDrafts.count === 0, `${uncertainDrafts.count} needs manual review`);
}

main();
