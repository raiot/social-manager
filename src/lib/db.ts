import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { dataPath } from "./paths";

export type DraftKind = "post" | "reply";
export type DraftStatus =
  | "pending_approval"
  | "approved"
  | "publishing"
  | "rejected"
  | "published"
  | "dry_run_complete"
  | "publish_uncertain"
  | "failed";
export type RetweetStatus =
  | "scout_requested"
  | "pending_approval"
  | "approved"
  | "publishing"
  | "rejected"
  | "published"
  | "dry_run_complete"
  | "publish_uncertain"
  | "failed";
export type RetweetAction = "retweet" | "quote";
export type JobType = "publish_draft" | "publish_retweet" | "scout_retweet";
export type JobEntityType = "draft" | "retweet_request";
export type JobStatus = "queued" | "running" | "succeeded" | "failed" | "manual_review" | "canceled";
export type JobHazardState = "safe" | "external_click_started";
export type TelegramNotificationKind =
  | "draft_publish_success"
  | "draft_publish_failure"
  | "draft_publish_uncertain"
  | "retweet_publish_success"
  | "retweet_publish_failure"
  | "retweet_publish_uncertain"
  | "retweet_candidate";
export type TelegramNotificationEntityType = "draft" | "retweet_request";
export type TelegramNotificationStatus = "queued" | "sending" | "sent" | "failed";

export interface Draft {
  id: string;
  kind: DraftKind;
  status: DraftStatus;
  text: string;
  original_text: string | null;
  topic: string | null;
  source: string | null;
  risk: string | null;
  checks_json: string | null;
  telegram_chat_id: string | null;
  telegram_message_id: number | null;
  x_target_url: string | null;
  fail_reason: string | null;
  created_at: string;
  updated_at: string;
  approved_at: string | null;
  published_at: string | null;
}

export interface DraftInput {
  kind: DraftKind;
  text: string;
  topic?: string;
  source?: string;
  risk?: string;
  checks?: unknown;
  xTargetUrl?: string;
  telegramChatId?: string;
}

export interface DuplicatePost {
  draftId: string;
  status: string;
  createdAt: string;
}

export interface RetweetRequest {
  id: string;
  status: RetweetStatus;
  tweet_url: string | null;
  tweet_text: string | null;
  author: string | null;
  action: RetweetAction | null;
  quote_text: string | null;
  telegram_chat_id: string | null;
  telegram_message_id: number | null;
  screenshot_path: string | null;
  fail_reason: string | null;
  created_at: string;
  updated_at: string;
  approved_at: string | null;
  published_at: string | null;
}

export interface RetweetCandidateInput {
  tweetUrl: string;
  tweetText: string;
  author?: string;
  screenshotPath: string;
}

export interface RejectionResult<T> {
  item: T;
  changed: boolean;
}

export interface Job {
  id: string;
  type: JobType;
  entity_type: JobEntityType;
  entity_id: string;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  run_at: string;
  locked_by: string | null;
  lock_expires_at: string | null;
  hazard_state: JobHazardState;
  last_error: string | null;
  payload_json: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface JobFailureResult {
  job: Job;
  final: boolean;
}

export interface TelegramNotification {
  id: string;
  kind: TelegramNotificationKind;
  entity_type: TelegramNotificationEntityType;
  entity_id: string;
  status: TelegramNotificationStatus;
  attempts: number;
  max_attempts: number;
  run_at: string;
  locked_by: string | null;
  lock_expires_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface TelegramNotificationFailureResult {
  notification: TelegramNotification;
  final: boolean;
}

export interface TelegramNotificationSummary {
  queued: number;
  sending: number;
  sent: number;
  failed: number;
  expired: number;
}

let dbInstance: Database.Database | undefined;
const publishMaxAttempts = 3;
const scoutMaxAttempts = 3;
const defaultRetryDelayMs = 60_000;
const telegramNotificationMaxAttempts = 5;
const telegramNotificationRetryDelaysMs = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60_000];

export function openDb(): Database.Database {
  if (dbInstance) {
    return dbInstance;
  }

  fs.mkdirSync(dataPath(), { recursive: true });
  const db = new Database(dataPath("poster.sqlite"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  migrate(db);
  dbInstance = db;
  return db;
}

function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS drafts (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      text TEXT NOT NULL,
      original_text TEXT,
      topic TEXT,
      source TEXT,
      risk TEXT,
      checks_json TEXT,
      telegram_chat_id TEXT,
      telegram_message_id INTEGER,
      x_target_url TEXT,
      fail_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      approved_at TEXT,
      published_at TEXT
    );

    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      draft_id TEXT,
      type TEXT NOT NULL,
      payload_json TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (draft_id) REFERENCES drafts(id)
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS post_fingerprints (
      fingerprint TEXT PRIMARY KEY,
      draft_id TEXT NOT NULL,
      normalized_text TEXT NOT NULL,
      text_snapshot TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (draft_id) REFERENCES drafts(id)
    );

    CREATE TABLE IF NOT EXISTS retweet_requests (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      tweet_url TEXT,
      tweet_text TEXT,
      author TEXT,
      action TEXT,
      quote_text TEXT,
      telegram_chat_id TEXT,
      telegram_message_id INTEGER,
      screenshot_path TEXT,
      fail_reason TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      approved_at TEXT,
      published_at TEXT
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      run_at TEXT NOT NULL,
      locked_by TEXT,
      lock_expires_at TEXT,
      hazard_state TEXT NOT NULL DEFAULT 'safe',
      last_error TEXT,
      payload_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );

    CREATE TABLE IF NOT EXISTS telegram_notifications (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      run_at TEXT NOT NULL,
      locked_by TEXT,
      lock_expires_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      started_at TEXT,
      finished_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_claim
      ON jobs(status, run_at, created_at);

    CREATE INDEX IF NOT EXISTS idx_jobs_entity
      ON jobs(type, entity_type, entity_id, created_at);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_entity
      ON jobs(type, entity_type, entity_id)
      WHERE status IN ('queued', 'running');

    CREATE INDEX IF NOT EXISTS idx_telegram_notifications_claim
      ON telegram_notifications(status, run_at, created_at);

    CREATE INDEX IF NOT EXISTS idx_telegram_notifications_entity
      ON telegram_notifications(kind, entity_type, entity_id, created_at);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_telegram_notifications_active_entity
      ON telegram_notifications(kind, entity_type, entity_id)
      WHERE status IN ('queued', 'sending');

    INSERT OR IGNORE INTO jobs (
      id, type, entity_type, entity_id, status, attempts, max_attempts, run_at,
      hazard_state, payload_json, created_at, updated_at
    )
    SELECT
      lower(hex(randomblob(16))),
      'publish_draft',
      'draft',
      drafts.id,
      'queued',
      0,
      3,
      COALESCE(drafts.approved_at, drafts.updated_at, drafts.created_at),
      'safe',
      '{}',
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM drafts
    WHERE drafts.status = 'approved'
      AND NOT EXISTS (
        SELECT 1 FROM jobs
        WHERE jobs.type = 'publish_draft'
          AND jobs.entity_type = 'draft'
          AND jobs.entity_id = drafts.id
          AND jobs.status IN ('queued', 'running')
      );

    INSERT OR IGNORE INTO jobs (
      id, type, entity_type, entity_id, status, attempts, max_attempts, run_at,
      hazard_state, payload_json, created_at, updated_at
    )
    SELECT
      lower(hex(randomblob(16))),
      'publish_retweet',
      'retweet_request',
      retweet_requests.id,
      'queued',
      0,
      3,
      COALESCE(retweet_requests.approved_at, retweet_requests.updated_at, retweet_requests.created_at),
      'safe',
      '{}',
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM retweet_requests
    WHERE retweet_requests.status = 'approved'
      AND NOT EXISTS (
        SELECT 1 FROM jobs
        WHERE jobs.type = 'publish_retweet'
          AND jobs.entity_type = 'retweet_request'
          AND jobs.entity_id = retweet_requests.id
          AND jobs.status IN ('queued', 'running')
      );

    INSERT OR IGNORE INTO jobs (
      id, type, entity_type, entity_id, status, attempts, max_attempts, run_at,
      hazard_state, payload_json, created_at, updated_at
    )
    SELECT
      lower(hex(randomblob(16))),
      'scout_retweet',
      'retweet_request',
      retweet_requests.id,
      'queued',
      0,
      3,
      retweet_requests.updated_at,
      'safe',
      '{}',
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
      strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM retweet_requests
    WHERE retweet_requests.status = 'scout_requested'
      AND NOT EXISTS (
        SELECT 1 FROM jobs
        WHERE jobs.type = 'scout_retweet'
          AND jobs.entity_type = 'retweet_request'
          AND jobs.entity_id = retweet_requests.id
          AND jobs.status IN ('queued', 'running')
      );
  `);
}

function nowIso(): string {
  return new Date().toISOString();
}

function insertEvent(db: Database.Database, draftId: string | null, type: string, payload: unknown): void {
  db.prepare("INSERT INTO events (id, draft_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(randomUUID(), draftId, type, JSON.stringify(payload ?? {}), nowIso());
}

function rowToDraft(row: unknown): Draft {
  return row as Draft;
}

function rowToRetweetRequest(row: unknown): RetweetRequest {
  return row as RetweetRequest;
}

function rowToJob(row: unknown): Job {
  return row as Job;
}

function rowToTelegramNotification(row: unknown): TelegramNotification {
  return row as TelegramNotification;
}

function canApproveDraftStatus(status: DraftStatus): boolean {
  return ["pending_approval", "failed", "dry_run_complete"].includes(status);
}

function canApproveRetweetStatus(status: RetweetStatus): boolean {
  return ["pending_approval", "failed", "dry_run_complete"].includes(status);
}

export function normalizePostText(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
}

export function postFingerprint(text: string): string {
  return createHash("sha256").update(normalizePostText(text)).digest("hex");
}

export function reservePostFingerprint(draft: Draft): DuplicatePost | undefined {
  const db = openDb();
  const fingerprint = postFingerprint(draft.text);
  const normalizedText = normalizePostText(draft.text);
  const now = nowIso();

  const inserted = db
    .prepare(`
      INSERT OR IGNORE INTO post_fingerprints (
        fingerprint, draft_id, normalized_text, text_snapshot, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'attempted', ?, ?)
    `)
    .run(fingerprint, draft.id, normalizedText, draft.text, now, now);

  if (inserted.changes === 1) {
    recordEvent(draft.id, "publisher.fingerprint_reserved", { fingerprint });
    return undefined;
  }

  const existing = db
    .prepare("SELECT draft_id, status, created_at FROM post_fingerprints WHERE fingerprint = ?")
    .get(fingerprint) as { draft_id: string; status: string; created_at: string } | undefined;

  if (!existing || existing.draft_id === draft.id) {
    return undefined;
  }

  return {
    draftId: existing.draft_id,
    status: existing.status,
    createdAt: existing.created_at,
  };
}

function updatePostFingerprintStatus(draftId: string, status: string): void {
  openDb()
    .prepare("UPDATE post_fingerprints SET status = ?, updated_at = ? WHERE draft_id = ?")
    .run(status, nowIso(), draftId);
}

function jobEntityType(type: JobType): JobEntityType {
  return type === "publish_draft" ? "draft" : "retweet_request";
}

function jobDraftId(job: Pick<Job, "entity_type" | "entity_id">): string | null {
  return job.entity_type === "draft" ? job.entity_id : null;
}

function getJobWithDb(db: Database.Database, id: string): Job | undefined {
  const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
  return row ? rowToJob(row) : undefined;
}

function getActiveJobWithDb(db: Database.Database, type: JobType, entityId: string): Job | undefined {
  const row = db
    .prepare(`
      SELECT * FROM jobs
      WHERE type = ?
        AND entity_type = ?
        AND entity_id = ?
        AND status IN ('queued', 'running')
      ORDER BY created_at DESC
      LIMIT 1
    `)
    .get(type, jobEntityType(type), entityId);
  return row ? rowToJob(row) : undefined;
}

function telegramNotificationEntityType(kind: TelegramNotificationKind): TelegramNotificationEntityType {
  return kind.startsWith("draft_") ? "draft" : "retweet_request";
}

function telegramNotificationDraftId(notification: Pick<TelegramNotification, "entity_type" | "entity_id">): string | null {
  return notification.entity_type === "draft" ? notification.entity_id : null;
}

function getTelegramNotificationWithDb(db: Database.Database, id: string): TelegramNotification | undefined {
  const row = db.prepare("SELECT * FROM telegram_notifications WHERE id = ?").get(id);
  return row ? rowToTelegramNotification(row) : undefined;
}

function getActiveTelegramNotificationWithDb(
  db: Database.Database,
  kind: TelegramNotificationKind,
  entityId: string,
): TelegramNotification | undefined {
  const row = db
    .prepare(`
      SELECT * FROM telegram_notifications
      WHERE kind = ?
        AND entity_type = ?
        AND entity_id = ?
        AND status IN ('queued', 'sending')
      ORDER BY created_at DESC
      LIMIT 1
    `)
    .get(kind, telegramNotificationEntityType(kind), entityId);
  return row ? rowToTelegramNotification(row) : undefined;
}

function enqueueJobWithDb(
  db: Database.Database,
  type: JobType,
  entityId: string,
  maxAttempts: number,
  payload: unknown = {},
  runAt = nowIso(),
): Job {
  const entityType = jobEntityType(type);
  const existing = getActiveJobWithDb(db, type, entityId);
  if (existing) {
    return existing;
  }

  const now = nowIso();
  const id = randomUUID();
  const result = db
    .prepare(`
      INSERT OR IGNORE INTO jobs (
        id, type, entity_type, entity_id, status, attempts, max_attempts, run_at,
        locked_by, lock_expires_at, hazard_state, last_error, payload_json,
        created_at, updated_at, started_at, finished_at
      ) VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, NULL, NULL, 'safe', NULL, ?, ?, ?, NULL, NULL)
    `)
    .run(id, type, entityType, entityId, maxAttempts, runAt, JSON.stringify(payload ?? {}), now, now);

  const job = result.changes === 1 ? getJobWithDb(db, id) : getActiveJobWithDb(db, type, entityId);
  if (!job) {
    throw new Error(`Could not enqueue ${type} job for ${entityId}.`);
  }
  if (result.changes === 1) {
    insertEvent(db, jobDraftId(job), "job.queued", { jobId: job.id, type, entityType, entityId });
  }
  return job;
}

function cancelActiveJobsForEntityWithDb(db: Database.Database, type: JobType, entityId: string, reason: string): void {
  const now = nowIso();
  const result = db
    .prepare(`
      UPDATE jobs
      SET status = 'canceled',
          locked_by = NULL,
          lock_expires_at = NULL,
          last_error = ?,
          updated_at = ?,
          finished_at = ?
      WHERE type = ?
        AND entity_type = ?
        AND entity_id = ?
        AND status IN ('queued', 'running')
        AND hazard_state = 'safe'
    `)
    .run(reason, now, now, type, jobEntityType(type), entityId);
  if (result.changes > 0) {
    insertEvent(db, type === "publish_draft" ? entityId : null, "job.canceled", { type, entityId, reason, count: result.changes });
  }
}

function telegramNotificationRetryRunAt(attempts: number): string {
  const delayMs = telegramNotificationRetryDelaysMs[Math.max(0, Math.min(attempts - 1, telegramNotificationRetryDelaysMs.length - 1))] ?? 60_000;
  return new Date(Date.now() + delayMs).toISOString();
}

function requeueOrFailTelegramNotificationWithDb(
  db: Database.Database,
  notification: TelegramNotification,
  reason: string,
): TelegramNotificationFailureResult {
  const now = nowIso();
  const final = notification.attempts >= notification.max_attempts;
  if (final) {
    const result = db
      .prepare(`
        UPDATE telegram_notifications
        SET status = 'failed',
            locked_by = NULL,
            lock_expires_at = NULL,
            last_error = ?,
            updated_at = ?,
            finished_at = ?
        WHERE id = ?
          AND status = 'sending'
      `)
      .run(reason, now, now, notification.id);
    if (result.changes !== 1) {
      throw new Error(`Could not fail Telegram notification ${notification.id} from status ${notification.status}.`);
    }
    insertEvent(db, telegramNotificationDraftId(notification), "telegram_notification.failed", {
      notificationId: notification.id,
      kind: notification.kind,
      entityId: notification.entity_id,
      reason,
    });
  } else {
    const nextRunAt = telegramNotificationRetryRunAt(notification.attempts);
    const result = db
      .prepare(`
        UPDATE telegram_notifications
        SET status = 'queued',
            run_at = ?,
            locked_by = NULL,
            lock_expires_at = NULL,
            last_error = ?,
            updated_at = ?
        WHERE id = ?
          AND status = 'sending'
      `)
      .run(nextRunAt, reason, now, notification.id);
    if (result.changes !== 1) {
      throw new Error(`Could not requeue Telegram notification ${notification.id} from status ${notification.status}.`);
    }
    insertEvent(db, telegramNotificationDraftId(notification), "telegram_notification.requeued", {
      notificationId: notification.id,
      kind: notification.kind,
      entityId: notification.entity_id,
      reason,
      runAt: nextRunAt,
    });
  }

  const updated = getTelegramNotificationWithDb(db, notification.id);
  if (!updated) {
    throw new Error(`Telegram notification not found after failure handling: ${notification.id}`);
  }
  return { notification: updated, final };
}

function retryRunAt(attempts: number): string {
  const delayMs = Math.min(defaultRetryDelayMs * 2 ** Math.max(0, attempts - 1), 15 * 60 * 1000);
  return new Date(Date.now() + delayMs).toISOString();
}

function resetEntityAfterSafeFailureWithDb(db: Database.Database, job: Job): void {
  const now = nowIso();
  if (job.type === "publish_draft") {
    db.prepare("UPDATE drafts SET status = 'approved', updated_at = ?, fail_reason = NULL WHERE id = ? AND status = 'publishing'").run(now, job.entity_id);
    return;
  }
  if (job.type === "publish_retweet") {
    db.prepare("UPDATE retweet_requests SET status = 'approved', updated_at = ?, fail_reason = NULL WHERE id = ? AND status = 'publishing'").run(now, job.entity_id);
    return;
  }
  db.prepare("UPDATE retweet_requests SET status = 'scout_requested', updated_at = ?, fail_reason = NULL WHERE id = ? AND status = 'publishing'").run(now, job.entity_id);
}

function markEntityFailedWithDb(db: Database.Database, job: Job, reason: string): void {
  const now = nowIso();
  if (job.type === "publish_draft") {
    const result = db
      .prepare("UPDATE drafts SET status = 'failed', fail_reason = ?, updated_at = ? WHERE id = ? AND status IN ('approved', 'publishing')")
      .run(reason, now, job.entity_id);
    if (result.changes > 0) {
      updatePostFingerprintStatus(job.entity_id, "failed");
      insertEvent(db, job.entity_id, "draft.failed", { reason });
    }
    return;
  }

  const result = db
    .prepare(`
      UPDATE retweet_requests
      SET status = 'failed',
          fail_reason = ?,
          updated_at = ?
      WHERE id = ?
        AND status IN ('scout_requested', 'pending_approval', 'approved', 'publishing')
    `)
    .run(reason, now, job.entity_id);
  if (result.changes > 0) {
    insertEvent(db, null, "retweet.failed", { requestId: job.entity_id, reason });
  }
}

function markEntityPublishUncertainWithDb(db: Database.Database, job: Job, reason: string): void {
  const now = nowIso();
  if (job.type === "publish_draft") {
    const result = db
      .prepare("UPDATE drafts SET status = 'publish_uncertain', fail_reason = ?, updated_at = ? WHERE id = ? AND status = 'publishing'")
      .run(reason, now, job.entity_id);
    if (result.changes > 0) {
      updatePostFingerprintStatus(job.entity_id, "publish_uncertain");
      insertEvent(db, job.entity_id, "draft.publish_uncertain", { reason });
    }
    return;
  }

  if (job.type === "publish_retweet") {
    const result = db
      .prepare("UPDATE retweet_requests SET status = 'publish_uncertain', fail_reason = ?, updated_at = ? WHERE id = ? AND status = 'publishing'")
      .run(reason, now, job.entity_id);
    if (result.changes > 0) {
      insertEvent(db, null, "retweet.publish_uncertain", { requestId: job.entity_id, reason });
    }
  }
}

function requeueOrFailSafeJobWithDb(db: Database.Database, job: Job, reason: string): JobFailureResult {
  const now = nowIso();
  const final = job.attempts >= job.max_attempts;
  if (final) {
    const result = db
      .prepare(`
        UPDATE jobs
        SET status = 'failed',
            locked_by = NULL,
            lock_expires_at = NULL,
            last_error = ?,
            updated_at = ?,
            finished_at = ?
        WHERE id = ?
          AND status = 'running'
          AND hazard_state = 'safe'
      `)
      .run(reason, now, now, job.id);
    if (result.changes !== 1) {
      throw new Error(`Could not fail job ${job.id} from status ${job.status}.`);
    }
    markEntityFailedWithDb(db, job, reason);
    insertEvent(db, jobDraftId(job), "job.failed", { jobId: job.id, type: job.type, entityId: job.entity_id, reason });
  } else {
    const nextRunAt = retryRunAt(job.attempts);
    const result = db
      .prepare(`
        UPDATE jobs
        SET status = 'queued',
            run_at = ?,
            locked_by = NULL,
            lock_expires_at = NULL,
            last_error = ?,
            updated_at = ?
        WHERE id = ?
          AND status = 'running'
          AND hazard_state = 'safe'
      `)
      .run(nextRunAt, reason, now, job.id);
    if (result.changes !== 1) {
      throw new Error(`Could not requeue job ${job.id} from status ${job.status}.`);
    }
    resetEntityAfterSafeFailureWithDb(db, job);
    insertEvent(db, jobDraftId(job), "job.requeued", { jobId: job.id, type: job.type, entityId: job.entity_id, reason, runAt: nextRunAt });
  }

  const updated = getJobWithDb(db, job.id);
  if (!updated) {
    throw new Error(`Job not found after failure handling: ${job.id}`);
  }
  return { job: updated, final };
}

export function createDraft(input: DraftInput): Draft {
  const db = openDb();
  const draft: Draft = {
    id: randomUUID(),
    kind: input.kind,
    status: "pending_approval",
    text: input.text,
    original_text: input.text,
    topic: input.topic ?? null,
    source: input.source ?? null,
    risk: input.risk ?? null,
    checks_json: input.checks ? JSON.stringify(input.checks) : null,
    telegram_chat_id: input.telegramChatId ?? null,
    telegram_message_id: null,
    x_target_url: input.xTargetUrl ?? null,
    fail_reason: null,
    created_at: nowIso(),
    updated_at: nowIso(),
    approved_at: null,
    published_at: null,
  };

  db.prepare(`
    INSERT INTO drafts (
      id, kind, status, text, original_text, topic, source, risk, checks_json,
      telegram_chat_id, telegram_message_id, x_target_url, fail_reason,
      created_at, updated_at, approved_at, published_at
    ) VALUES (
      @id, @kind, @status, @text, @original_text, @topic, @source, @risk, @checks_json,
      @telegram_chat_id, @telegram_message_id, @x_target_url, @fail_reason,
      @created_at, @updated_at, @approved_at, @published_at
    )
  `).run(draft);

  recordEvent(draft.id, "draft.created", { kind: draft.kind, source: draft.source });
  return draft;
}

export function createRetweetScoutRequest(chatId: string): RetweetRequest {
  const db = openDb();
  const request: RetweetRequest = {
    id: randomUUID(),
    status: "scout_requested",
    tweet_url: null,
    tweet_text: null,
    author: null,
    action: null,
    quote_text: null,
    telegram_chat_id: chatId,
    telegram_message_id: null,
    screenshot_path: null,
    fail_reason: null,
    created_at: nowIso(),
    updated_at: nowIso(),
    approved_at: null,
    published_at: null,
  };

  const create = db.transaction(() => {
    db.prepare(`
        INSERT INTO retweet_requests (
          id, status, tweet_url, tweet_text, author, action, quote_text,
          telegram_chat_id, telegram_message_id, screenshot_path, fail_reason,
          created_at, updated_at, approved_at, published_at
        ) VALUES (
          @id, @status, @tweet_url, @tweet_text, @author, @action, @quote_text,
          @telegram_chat_id, @telegram_message_id, @screenshot_path, @fail_reason,
          @created_at, @updated_at, @approved_at, @published_at
        )
      `)
      .run(request);
    insertEvent(db, null, "retweet.scout_requested", { requestId: request.id, chatId });
    enqueueJobWithDb(db, "scout_retweet", request.id, scoutMaxAttempts);
  });
  create();
  return request;
}

export function getDraft(id: string): Draft | undefined {
  const row = openDb().prepare("SELECT * FROM drafts WHERE id = ?").get(id);
  return row ? rowToDraft(row) : undefined;
}

export function findDraftsByIdPrefix(prefix: string, limit = 5): Draft[] {
  return openDb()
    .prepare("SELECT * FROM drafts WHERE id LIKE ? ORDER BY created_at DESC LIMIT ?")
    .all(`${prefix}%`, limit)
    .map(rowToDraft);
}

export function getRetweetRequest(id: string): RetweetRequest | undefined {
  const row = openDb().prepare("SELECT * FROM retweet_requests WHERE id = ?").get(id);
  return row ? rowToRetweetRequest(row) : undefined;
}

export function findRetweetRequestsByIdPrefix(prefix: string, limit = 5): RetweetRequest[] {
  return openDb()
    .prepare("SELECT * FROM retweet_requests WHERE id LIKE ? ORDER BY created_at DESC LIMIT ?")
    .all(`${prefix}%`, limit)
    .map(rowToRetweetRequest);
}

export function enqueuePublishDraftJob(draftId: string): Job {
  return enqueueJobWithDb(openDb(), "publish_draft", draftId, publishMaxAttempts);
}

export function enqueuePublishRetweetJob(requestId: string): Job {
  return enqueueJobWithDb(openDb(), "publish_retweet", requestId, publishMaxAttempts);
}

export function enqueueRetweetScoutJob(requestId: string): Job {
  return enqueueJobWithDb(openDb(), "scout_retweet", requestId, scoutMaxAttempts);
}

export function enqueueTelegramNotification(kind: TelegramNotificationKind, entityId: string): TelegramNotification {
  const db = openDb();
  const entityType = telegramNotificationEntityType(kind);
  const existing = getActiveTelegramNotificationWithDb(db, kind, entityId);
  if (existing) {
    return existing;
  }

  const now = nowIso();
  const id = randomUUID();
  const result = db
    .prepare(`
      INSERT OR IGNORE INTO telegram_notifications (
        id, kind, entity_type, entity_id, status, attempts, max_attempts, run_at,
        locked_by, lock_expires_at, last_error, created_at, updated_at, started_at, finished_at
      ) VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, NULL, NULL, NULL, ?, ?, NULL, NULL)
    `)
    .run(id, kind, entityType, entityId, telegramNotificationMaxAttempts, now, now, now);

  const notification = result.changes === 1 ? getTelegramNotificationWithDb(db, id) : getActiveTelegramNotificationWithDb(db, kind, entityId);
  if (!notification) {
    throw new Error(`Could not enqueue Telegram notification ${kind} for ${entityId}.`);
  }
  if (result.changes === 1) {
    insertEvent(db, telegramNotificationDraftId(notification), "telegram_notification.queued", {
      notificationId: notification.id,
      kind,
      entityType,
      entityId,
    });
  }
  return notification;
}

export function getLatestJobForEntity(type: JobType, entityId: string): Job | undefined {
  const row = openDb()
    .prepare(`
      SELECT * FROM jobs
      WHERE type = ?
        AND entity_type = ?
        AND entity_id = ?
      ORDER BY
        CASE status
          WHEN 'running' THEN 0
          WHEN 'queued' THEN 1
          WHEN 'manual_review' THEN 2
          WHEN 'failed' THEN 3
          WHEN 'succeeded' THEN 4
          ELSE 5
        END,
        created_at DESC
      LIMIT 1
    `)
    .get(type, jobEntityType(type), entityId);
  return row ? rowToJob(row) : undefined;
}

export function claimNextTelegramNotification(workerId: string, leaseMs: number): TelegramNotification | undefined {
  const db = openDb();
  const claim = db.transaction(() => {
    const now = nowIso();
    const notification = db
      .prepare(`
        SELECT * FROM telegram_notifications
        WHERE status = 'queued'
          AND run_at <= ?
        ORDER BY run_at ASC, created_at ASC
        LIMIT 1
      `)
      .get(now) as TelegramNotification | undefined;
    if (!notification) {
      return undefined;
    }

    const lockExpiresAt = new Date(Date.now() + leaseMs).toISOString();
    const result = db
      .prepare(`
        UPDATE telegram_notifications
        SET status = 'sending',
            attempts = attempts + 1,
            locked_by = ?,
            lock_expires_at = ?,
            started_at = COALESCE(started_at, ?),
            updated_at = ?
        WHERE id = ?
          AND status = 'queued'
      `)
      .run(workerId, lockExpiresAt, now, now, notification.id);
    if (result.changes !== 1) {
      return undefined;
    }
    const claimed = getTelegramNotificationWithDb(db, notification.id);
    if (claimed) {
      insertEvent(db, telegramNotificationDraftId(claimed), "telegram_notification.claimed", {
        notificationId: claimed.id,
        kind: claimed.kind,
        entityId: claimed.entity_id,
        workerId,
      });
    }
    return claimed;
  });
  return claim();
}

export function completeTelegramNotification(notificationId: string): TelegramNotification {
  const db = openDb();
  const now = nowIso();
  const result = db
    .prepare(`
      UPDATE telegram_notifications
      SET status = 'sent',
          locked_by = NULL,
          lock_expires_at = NULL,
          last_error = NULL,
          updated_at = ?,
          finished_at = ?
      WHERE id = ?
        AND status = 'sending'
    `)
    .run(now, now, notificationId);
  if (result.changes !== 1) {
    const current = getTelegramNotificationWithDb(db, notificationId);
    throw new Error(`Could not complete Telegram notification ${notificationId} from status ${current?.status ?? "missing"}.`);
  }
  const notification = getTelegramNotificationWithDb(db, notificationId);
  if (!notification) {
    throw new Error(`Telegram notification not found after completion: ${notificationId}`);
  }
  insertEvent(db, telegramNotificationDraftId(notification), "telegram_notification.sent", {
    notificationId: notification.id,
    kind: notification.kind,
    entityId: notification.entity_id,
  });
  return notification;
}

export function failTelegramNotification(notificationId: string, reason: string): TelegramNotificationFailureResult {
  const db = openDb();
  const fail = db.transaction(() => {
    const notification = getTelegramNotificationWithDb(db, notificationId);
    if (!notification) {
      throw new Error(`Telegram notification not found while marking failure: ${notificationId}`);
    }
    if (notification.status === "failed") {
      return { notification, final: true };
    }
    if (notification.status !== "sending") {
      throw new Error(`Could not fail Telegram notification ${notificationId}; it is ${notification.status}.`);
    }
    return requeueOrFailTelegramNotificationWithDb(db, notification, reason);
  });
  return fail();
}

export function recoverExpiredTelegramNotifications(now = nowIso()): TelegramNotification[] {
  const db = openDb();
  const recover = db.transaction(() => {
    const expired = db
      .prepare(`
        SELECT * FROM telegram_notifications
        WHERE status = 'sending'
          AND lock_expires_at IS NOT NULL
          AND lock_expires_at < ?
        ORDER BY lock_expires_at ASC
      `)
      .all(now)
      .map(rowToTelegramNotification);
    const recovered: TelegramNotification[] = [];
    for (const notification of expired) {
      const reason = `Telegram notification lease expired at ${notification.lock_expires_at ?? "unknown"}`;
      recovered.push(requeueOrFailTelegramNotificationWithDb(db, notification, reason).notification);
    }
    return recovered;
  });
  return recover();
}

export function telegramNotificationSummary(now = nowIso()): TelegramNotificationSummary {
  const db = openDb();
  const rows = db
    .prepare("SELECT status, COUNT(*) AS count FROM telegram_notifications GROUP BY status")
    .all() as Array<{ status: TelegramNotificationStatus; count: number }>;
  const summary: TelegramNotificationSummary = {
    queued: 0,
    sending: 0,
    sent: 0,
    failed: 0,
    expired: 0,
  };
  for (const row of rows) {
    summary[row.status] = row.count;
  }
  const expired = db
    .prepare("SELECT COUNT(*) AS count FROM telegram_notifications WHERE status = 'sending' AND lock_expires_at IS NOT NULL AND lock_expires_at < ?")
    .get(now) as { count: number };
  summary.expired = expired.count;
  return summary;
}

export function claimNextJob(workerId: string, leaseMs: number): Job | undefined {
  const db = openDb();
  const claim = db.transaction(() => {
    const now = nowIso();
    const job = db
      .prepare(`
        SELECT * FROM jobs
        WHERE status = 'queued'
          AND run_at <= ?
        ORDER BY run_at ASC, created_at ASC
        LIMIT 1
      `)
      .get(now) as Job | undefined;
    if (!job) {
      return undefined;
    }

    const lockExpiresAt = new Date(Date.now() + leaseMs).toISOString();
    const result = db
      .prepare(`
        UPDATE jobs
        SET status = 'running',
            attempts = attempts + 1,
            locked_by = ?,
            lock_expires_at = ?,
            started_at = COALESCE(started_at, ?),
            updated_at = ?
        WHERE id = ?
          AND status = 'queued'
      `)
      .run(workerId, lockExpiresAt, now, now, job.id);
    if (result.changes !== 1) {
      return undefined;
    }
    insertEvent(db, jobDraftId(job), "job.claimed", { jobId: job.id, type: job.type, entityId: job.entity_id, workerId });
    return getJobWithDb(db, job.id);
  });
  return claim();
}

export function heartbeatJob(jobId: string, leaseMs = 10 * 60 * 1000): Job {
  const now = nowIso();
  const lockExpiresAt = new Date(Date.now() + leaseMs).toISOString();
  const result = openDb()
    .prepare("UPDATE jobs SET lock_expires_at = ?, updated_at = ? WHERE id = ? AND status = 'running'")
    .run(lockExpiresAt, now, jobId);
  if (result.changes !== 1) {
    throw new Error(`Could not heartbeat job ${jobId}; it is not running.`);
  }
  const job = getJobWithDb(openDb(), jobId);
  if (!job) {
    throw new Error(`Job not found after heartbeat: ${jobId}`);
  }
  return job;
}

export function markJobExternalClickStarted(jobId: string): Job {
  const now = nowIso();
  const result = openDb()
    .prepare(`
      UPDATE jobs
      SET hazard_state = 'external_click_started',
          updated_at = ?
      WHERE id = ?
        AND status = 'running'
    `)
    .run(now, jobId);
  const job = getJobWithDb(openDb(), jobId);
  if (!job) {
    throw new Error(`Job not found while marking external click: ${jobId}`);
  }
  if (result.changes !== 1 && job.hazard_state !== "external_click_started") {
    throw new Error(`Could not mark job ${jobId} external_click_started from status ${job.status}.`);
  }
  insertEvent(openDb(), jobDraftId(job), "job.external_click_started", { jobId: job.id, type: job.type, entityId: job.entity_id });
  return job;
}

export function completeJob(jobId: string): Job {
  const db = openDb();
  const now = nowIso();
  const result = db
    .prepare(`
      UPDATE jobs
      SET status = 'succeeded',
          locked_by = NULL,
          lock_expires_at = NULL,
          last_error = NULL,
          updated_at = ?,
          finished_at = ?
      WHERE id = ?
        AND status = 'running'
    `)
    .run(now, now, jobId);
  if (result.changes !== 1) {
    const current = getJobWithDb(db, jobId);
    throw new Error(`Could not complete job ${jobId} from status ${current?.status ?? "missing"}.`);
  }
  const job = getJobWithDb(db, jobId);
  if (!job) {
    throw new Error(`Job not found after completion: ${jobId}`);
  }
  insertEvent(db, jobDraftId(job), "job.succeeded", { jobId: job.id, type: job.type, entityId: job.entity_id });
  return job;
}

export function failJobBeforeClick(jobId: string, reason: string): JobFailureResult {
  const db = openDb();
  const fail = db.transaction(() => {
    const job = getJobWithDb(db, jobId);
    if (!job) {
      throw new Error(`Job not found while marking failure: ${jobId}`);
    }
    if (job.status === "canceled") {
      return { job, final: true };
    }
    if (job.status !== "running") {
      throw new Error(`Could not fail job ${jobId}; it is ${job.status}.`);
    }
    if (job.hazard_state !== "safe") {
      const reviewed = manualReviewJob(jobId, reason);
      return { job: reviewed, final: true };
    }
    return requeueOrFailSafeJobWithDb(db, job, reason);
  });
  return fail();
}

export function manualReviewJob(jobId: string, reason: string): Job {
  const db = openDb();
  const now = nowIso();
  const result = db
    .prepare(`
      UPDATE jobs
      SET status = 'manual_review',
          locked_by = NULL,
          lock_expires_at = NULL,
          last_error = ?,
          updated_at = ?,
          finished_at = ?
      WHERE id = ?
        AND status = 'running'
    `)
    .run(reason, now, now, jobId);
  const job = getJobWithDb(db, jobId);
  if (!job) {
    throw new Error(`Job not found while marking manual review: ${jobId}`);
  }
  if (result.changes !== 1 && job.status !== "manual_review") {
    throw new Error(`Could not mark job ${jobId} manual_review from status ${job.status}.`);
  }
  insertEvent(db, jobDraftId(job), "job.manual_review", { jobId: job.id, type: job.type, entityId: job.entity_id, reason });
  return job;
}

export function recoverExpiredJobs(now = nowIso()): Job[] {
  const db = openDb();
  const recover = db.transaction(() => {
    const expired = db
      .prepare(`
        SELECT * FROM jobs
        WHERE status = 'running'
          AND lock_expires_at IS NOT NULL
          AND lock_expires_at < ?
        ORDER BY lock_expires_at ASC
      `)
      .all(now)
      .map(rowToJob);
    const recovered: Job[] = [];
    for (const job of expired) {
      const reason = `Worker lease expired at ${job.lock_expires_at ?? "unknown"}`;
      if (job.hazard_state === "external_click_started") {
        markEntityPublishUncertainWithDb(db, job, reason);
        const reviewed = manualReviewJob(job.id, reason);
        recovered.push(reviewed);
        continue;
      }
      recovered.push(requeueOrFailSafeJobWithDb(db, job, reason).job);
    }
    return recovered;
  });
  return recover();
}

export function listDrafts(statuses: DraftStatus[], limit = 10): Draft[] {
  const placeholders = statuses.map(() => "?").join(",");
  return openDb()
    .prepare(`SELECT * FROM drafts WHERE status IN (${placeholders}) ORDER BY created_at DESC LIMIT ?`)
    .all(...statuses, limit)
    .map(rowToDraft);
}

export function listApprovedForPublish(limit = 5): Draft[] {
  return openDb()
    .prepare("SELECT * FROM drafts WHERE status = 'approved' ORDER BY approved_at ASC, created_at ASC LIMIT ?")
    .all(limit)
    .map(rowToDraft);
}

export function claimDraftForPublish(id: string): Draft | undefined {
  const result = openDb()
    .prepare("UPDATE drafts SET status = 'publishing', updated_at = ?, fail_reason = NULL WHERE id = ? AND status = 'approved'")
    .run(nowIso(), id);
  if (result.changes !== 1) {
    return undefined;
  }
  recordEvent(id, "draft.publish_claimed", {});
  const draft = getDraft(id);
  if (!draft) {
    throw new Error(`Draft not found after publish claim: ${id}`);
  }
  return draft;
}

export function listRetweetRequests(statuses: RetweetStatus[], limit = 10): RetweetRequest[] {
  const placeholders = statuses.map(() => "?").join(",");
  return openDb()
    .prepare(`SELECT * FROM retweet_requests WHERE status IN (${placeholders}) ORDER BY created_at ASC LIMIT ?`)
    .all(...statuses, limit)
    .map(rowToRetweetRequest);
}

export function listApprovedRetweetsForPublish(limit = 5): RetweetRequest[] {
  return openDb()
    .prepare("SELECT * FROM retweet_requests WHERE status = 'approved' ORDER BY approved_at ASC, created_at ASC LIMIT ?")
    .all(limit)
    .map(rowToRetweetRequest);
}

export function claimRetweetRequestForPublish(id: string): RetweetRequest | undefined {
  const result = openDb()
    .prepare("UPDATE retweet_requests SET status = 'publishing', updated_at = ?, fail_reason = NULL WHERE id = ? AND status = 'approved'")
    .run(nowIso(), id);
  if (result.changes !== 1) {
    return undefined;
  }
  recordEvent(null, "retweet.publish_claimed", { requestId: id });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after publish claim: ${id}`);
  }
  return request;
}

export function claimRetweetScoutForPublish(id: string): RetweetRequest | undefined {
  const result = openDb()
    .prepare("UPDATE retweet_requests SET status = 'publishing', updated_at = ?, fail_reason = NULL WHERE id = ? AND status = 'scout_requested'")
    .run(nowIso(), id);
  if (result.changes !== 1) {
    return undefined;
  }
  recordEvent(null, "retweet.scout_claimed", { requestId: id });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after scout claim: ${id}`);
  }
  return request;
}

export function findPublishedRetweetByUrl(tweetUrl: string, excludeId?: string): RetweetRequest | undefined {
  const row = openDb()
    .prepare(`
      SELECT * FROM retweet_requests
      WHERE tweet_url = ?
        AND status IN ('published', 'dry_run_complete')
        AND (? IS NULL OR id != ?)
      ORDER BY published_at DESC
      LIMIT 1
    `)
    .get(tweetUrl, excludeId ?? null, excludeId ?? null);
  return row ? rowToRetweetRequest(row) : undefined;
}

export function updateDraftText(id: string, text: string, checks: unknown, risk: string, source?: string): Draft {
  const db = openDb();
  const now = nowIso();
  const update = db.transaction(() => {
    cancelActiveJobsForEntityWithDb(db, "publish_draft", id, "draft edited before publish");
    const result = db
    .prepare(`
      UPDATE drafts
      SET text = ?,
          status = 'pending_approval',
          approved_at = NULL,
          source = COALESCE(?, source),
          checks_json = ?,
          risk = ?,
          fail_reason = NULL,
          updated_at = ?
      WHERE id = ?
    `)
    .run(text, source ?? null, JSON.stringify(checks), risk, now, id);
    if (result.changes !== 1) {
      throw new Error(`Draft not found while updating: ${id}`);
    }
    insertEvent(db, id, "draft.edited", { risk, approval_reset: true, source });
  });
  update();
  const draft = getDraft(id);
  if (!draft) {
    throw new Error(`Draft not found after update: ${id}`);
  }
  return draft;
}

export function setDraftTelegramMessage(id: string, chatId: string, messageId: number): void {
  const result = openDb()
    .prepare("UPDATE drafts SET telegram_chat_id = ?, telegram_message_id = ?, updated_at = ? WHERE id = ?")
    .run(chatId, messageId, nowIso(), id);
  if (result.changes !== 1) {
    throw new Error(`Draft not found while setting Telegram message: ${id}`);
  }
}

export function setRetweetTelegramMessage(id: string, messageId: number): void {
  const result = openDb()
    .prepare("UPDATE retweet_requests SET telegram_message_id = ?, updated_at = ? WHERE id = ?")
    .run(messageId, nowIso(), id);
  if (result.changes !== 1) {
    throw new Error(`Retweet request not found while setting Telegram message: ${id}`);
  }
}

export function setRetweetCandidate(id: string, input: RetweetCandidateInput): RetweetRequest {
  const result = openDb()
    .prepare(`
      UPDATE retweet_requests
      SET status = 'pending_approval',
          tweet_url = ?,
          tweet_text = ?,
          author = ?,
          screenshot_path = ?,
          fail_reason = NULL,
          updated_at = ?
      WHERE id = ?
    `)
    .run(input.tweetUrl, input.tweetText, input.author ?? null, input.screenshotPath, nowIso(), id);
  if (result.changes !== 1) {
    throw new Error(`Retweet request not found while setting candidate: ${id}`);
  }
  recordEvent(null, "retweet.candidate_selected", { requestId: id, tweetUrl: input.tweetUrl });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after candidate update: ${id}`);
  }
  return request;
}

export function retryRetweetScoutRequest(id: string): RetweetRequest {
  const db = openDb();
  const retry = db.transaction(() => {
    const result = db
      .prepare(`
        UPDATE retweet_requests
        SET status = 'scout_requested',
            fail_reason = NULL,
            updated_at = ?
        WHERE id = ?
      `)
      .run(nowIso(), id);
    if (result.changes !== 1) {
      throw new Error(`Retweet request not found while retrying scout: ${id}`);
    }
    insertEvent(db, null, "retweet.scout_retry_requested", { requestId: id });
    enqueueJobWithDb(db, "scout_retweet", id, scoutMaxAttempts);
  });
  retry();
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after scout retry: ${id}`);
  }
  return request;
}

export function updateRetweetQuoteText(id: string, quoteText: string): RetweetRequest {
  const db = openDb();
  const update = db.transaction(() => {
    cancelActiveJobsForEntityWithDb(db, "publish_retweet", id, "retweet quote edited before publish");
    const result = db
      .prepare(`
        UPDATE retweet_requests
        SET status = 'pending_approval',
            action = 'quote',
            quote_text = ?,
            approved_at = NULL,
            fail_reason = NULL,
            updated_at = ?
        WHERE id = ?
      `)
      .run(quoteText, nowIso(), id);
    if (result.changes !== 1) {
      throw new Error(`Retweet request not found while updating quote: ${id}`);
    }
    insertEvent(db, null, "retweet.quote_text_updated", { requestId: id });
  });
  update();
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after quote update: ${id}`);
  }
  return request;
}

export function approveRetweetRequest(id: string, action: RetweetAction, quoteText?: string): RetweetRequest {
  const db = openDb();
  const approve = db.transaction(() => {
    const request = getRetweetRequest(id);
    if (!request) {
      throw new Error(`Retweet request not found: ${id}`);
    }
    if (request.status === "approved" && request.action === action) {
      enqueueJobWithDb(db, "publish_retweet", id, publishMaxAttempts);
      return request;
    }
    if (!canApproveRetweetStatus(request.status)) {
      throw new Error(`Retweet request ${id} is ${request.status} and cannot be approved.`);
    }

    const result = db
      .prepare(`
        UPDATE retweet_requests
        SET status = 'approved',
            action = ?,
            quote_text = COALESCE(?, quote_text),
            approved_at = ?,
            fail_reason = NULL,
            updated_at = ?
        WHERE id = ? AND status = ?
      `)
      .run(action, quoteText ?? null, nowIso(), nowIso(), id, request.status);
    if (result.changes !== 1) {
      throw new Error(`Retweet request ${id} changed while approving; try /retweets and approve the current state.`);
    }
    insertEvent(db, null, "retweet.approved", { requestId: id, action });
    enqueueJobWithDb(db, "publish_retweet", id, publishMaxAttempts);
    const updated = getRetweetRequest(id);
    if (!updated) {
      throw new Error(`Retweet request not found after approval: ${id}`);
    }
    return updated;
  });
  const updated = approve();
  if (!updated) {
    throw new Error(`Retweet request not found after approval: ${id}`);
  }
  return updated;
}

export function rejectRetweetRequest(id: string, reason?: string): RetweetRequest {
  return rejectRetweetRequestIfNeeded(id, reason).item;
}

export function rejectRetweetRequestIfNeeded(id: string, reason?: string): RejectionResult<RetweetRequest> {
  const db = openDb();
  const result = db.transaction(() => {
    cancelActiveJobsForEntityWithDb(db, "publish_retweet", id, reason ?? "retweet rejected");
    cancelActiveJobsForEntityWithDb(db, "scout_retweet", id, reason ?? "retweet rejected");
    const update = db
      .prepare("UPDATE retweet_requests SET status = 'rejected', fail_reason = ?, updated_at = ? WHERE id = ? AND status != 'rejected'")
      .run(reason ?? null, nowIso(), id);
    if (update.changes > 0) {
      insertEvent(db, null, "retweet.rejected", { requestId: id, reason });
    }
    return update;
  })();
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after rejection: ${id}`);
  }
  return { item: request, changed: result.changes > 0 };
}

export function markRetweetFailed(id: string, reason: string): RetweetRequest {
  const current = getRetweetRequest(id);
  if (!current) {
    throw new Error(`Retweet request not found while marking failed: ${id}`);
  }
  if (current.status === "failed") {
    return current;
  }
  const result = openDb()
    .prepare("UPDATE retweet_requests SET status = 'failed', fail_reason = ?, updated_at = ? WHERE id = ? AND status IN ('scout_requested', 'pending_approval', 'approved', 'publishing')")
    .run(reason, nowIso(), id);
  if (result.changes !== 1) {
    throw new Error(`Could not mark retweet request ${id} failed from status ${current.status}. Original failure: ${reason}`);
  }
  recordEvent(null, "retweet.failed", { requestId: id, reason });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after failure: ${id}`);
  }
  return request;
}

export function markRetweetPublished(id: string, status: "published" | "dry_run_complete", payload: unknown): RetweetRequest {
  const current = getRetweetRequest(id);
  if (!current) {
    throw new Error(`Retweet request not found while marking ${status}: ${id}`);
  }
  if (current.status === status) {
    return current;
  }
  const result = openDb()
    .prepare("UPDATE retweet_requests SET status = ?, published_at = ?, updated_at = ?, fail_reason = NULL WHERE id = ? AND status = 'publishing'")
    .run(status, nowIso(), nowIso(), id);
  if (result.changes !== 1) {
    throw new Error(`Could not mark retweet request ${id} ${status} from status ${current.status}. Manual publish review required.`);
  }
  recordEvent(null, status === "published" ? "retweet.published" : "retweet.dry_run_complete", { requestId: id, ...((payload as object | null) ?? {}) });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after publish: ${id}`);
  }
  return request;
}

export function markRetweetPublishUncertain(id: string, reason: string, payload: unknown): RetweetRequest {
  const current = getRetweetRequest(id);
  if (!current) {
    throw new Error(`Retweet request not found while marking publish uncertain: ${id}`);
  }
  if (["published", "dry_run_complete", "publish_uncertain"].includes(current.status)) {
    return current;
  }
  const result = openDb()
    .prepare("UPDATE retweet_requests SET status = 'publish_uncertain', fail_reason = ?, updated_at = ? WHERE id = ? AND status = 'publishing'")
    .run(reason, nowIso(), id);
  if (result.changes !== 1) {
    throw new Error(`Could not mark retweet request ${id} publish_uncertain from status ${current.status}.`);
  }
  recordEvent(null, "retweet.publish_uncertain", { requestId: id, reason, ...((payload as object | null) ?? {}) });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after publish uncertainty: ${id}`);
  }
  return request;
}

export function approveDraft(id: string): Draft {
  const db = openDb();
  const approve = db.transaction(() => {
    const draft = getDraft(id);
    if (!draft) {
      throw new Error(`Draft not found: ${id}`);
    }
    if (draft.status === "approved") {
      enqueueJobWithDb(db, "publish_draft", id, publishMaxAttempts);
      return draft;
    }
    if (!canApproveDraftStatus(draft.status)) {
      throw new Error(`Draft ${id} is ${draft.status} and cannot be approved.`);
    }

    const result = db
      .prepare("UPDATE drafts SET status = 'approved', approved_at = ?, updated_at = ?, fail_reason = NULL WHERE id = ? AND status = ?")
      .run(nowIso(), nowIso(), id, draft.status);
    if (result.changes !== 1) {
      throw new Error(`Draft ${id} changed while approving; try /queue and approve the current state.`);
    }
    insertEvent(db, id, "draft.approved", {});
    enqueueJobWithDb(db, "publish_draft", id, publishMaxAttempts);
    const updated = getDraft(id);
    if (!updated) {
      throw new Error(`Draft not found after approval: ${id}`);
    }
    return updated;
  });
  return approve();
}

export function rejectDraft(id: string, reason?: string): Draft {
  return rejectDraftIfNeeded(id, reason).item;
}

export function rejectDraftIfNeeded(id: string, reason?: string): RejectionResult<Draft> {
  const db = openDb();
  const result = db.transaction(() => {
    cancelActiveJobsForEntityWithDb(db, "publish_draft", id, reason ?? "draft rejected");
    const update = db
      .prepare("UPDATE drafts SET status = 'rejected', fail_reason = ?, updated_at = ? WHERE id = ? AND status != 'rejected'")
      .run(reason ?? null, nowIso(), id);
    if (update.changes > 0) {
      insertEvent(db, id, "draft.rejected", { reason });
    }
    return update;
  })();
  const draft = getDraft(id);
  if (!draft) {
    throw new Error(`Draft not found after rejection: ${id}`);
  }
  return { item: draft, changed: result.changes > 0 };
}

export function markDraftFailed(id: string, reason: string): Draft {
  const current = getDraft(id);
  if (!current) {
    throw new Error(`Draft not found while marking failed: ${id}`);
  }
  if (current.status === "failed") {
    return current;
  }
  const result = openDb()
    .prepare("UPDATE drafts SET status = 'failed', fail_reason = ?, updated_at = ? WHERE id = ? AND status IN ('approved', 'publishing')")
    .run(reason, nowIso(), id);
  if (result.changes !== 1) {
    throw new Error(`Could not mark draft ${id} failed from status ${current.status}. Original failure: ${reason}`);
  }
  recordEvent(id, "draft.failed", { reason });
  const draft = getDraft(id);
  if (!draft) {
    throw new Error(`Draft not found after failure: ${id}`);
  }
  return draft;
}

export function markDraftPublished(id: string, status: "published" | "dry_run_complete", payload: unknown): Draft {
  const current = getDraft(id);
  if (!current) {
    throw new Error(`Draft not found while marking ${status}: ${id}`);
  }
  if (current.status === status) {
    return current;
  }
  const result = openDb()
    .prepare("UPDATE drafts SET status = ?, published_at = ?, updated_at = ?, fail_reason = NULL WHERE id = ? AND status = 'publishing'")
    .run(status, nowIso(), nowIso(), id);
  if (result.changes !== 1) {
    throw new Error(`Could not mark draft ${id} ${status} from status ${current.status}. Manual publish review required.`);
  }
  updatePostFingerprintStatus(id, status);
  recordEvent(id, status === "published" ? "draft.published" : "draft.dry_run_complete", payload);
  const draft = getDraft(id);
  if (!draft) {
    throw new Error(`Draft not found after publish: ${id}`);
  }
  return draft;
}

export function markDraftPublishUncertain(id: string, reason: string, payload: unknown): Draft {
  const current = getDraft(id);
  if (!current) {
    throw new Error(`Draft not found while marking publish uncertain: ${id}`);
  }
  if (["published", "dry_run_complete", "publish_uncertain"].includes(current.status)) {
    return current;
  }
  const result = openDb()
    .prepare("UPDATE drafts SET status = 'publish_uncertain', fail_reason = ?, updated_at = ? WHERE id = ? AND status = 'publishing'")
    .run(reason, nowIso(), id);
  if (result.changes !== 1) {
    throw new Error(`Could not mark draft ${id} publish_uncertain from status ${current.status}.`);
  }
  updatePostFingerprintStatus(id, "publish_uncertain");
  recordEvent(id, "draft.publish_uncertain", { reason, ...((payload as object | null) ?? {}) });
  const draft = getDraft(id);
  if (!draft) {
    throw new Error(`Draft not found after publish uncertainty: ${id}`);
  }
  return draft;
}

export function recordEvent(draftId: string | null, type: string, payload: unknown): void {
  insertEvent(openDb(), draftId, type, payload);
}

export function getSetting(key: string): string | undefined {
  const row = openDb().prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(key: string, value: string): void {
  openDb()
    .prepare(`
      INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `)
    .run(key, value, nowIso());
}

export function isPaused(): boolean {
  return getSetting("paused") === "true";
}

export function countPublishedSince(isoDate: string): number {
  const row = openDb()
    .prepare("SELECT COUNT(*) AS count FROM drafts WHERE status = 'published' AND published_at >= ?")
    .get(isoDate) as { count: number };
  return row.count;
}

export function lastPublishedDraft(): Draft | undefined {
  const row = openDb()
    .prepare("SELECT * FROM drafts WHERE status = 'published' ORDER BY published_at DESC LIMIT 1")
    .get();
  return row ? rowToDraft(row) : undefined;
}

export function screenshotPath(draftId: string, label: string): string {
  const dir = dataPath("screenshots", draftId);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${Date.now()}-${label}.png`);
}
