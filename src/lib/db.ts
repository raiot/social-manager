import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { dataPath } from "./paths";

export type DraftKind = "post" | "reply";
export type DraftStatus =
  | "pending_approval"
  | "approved"
  | "rejected"
  | "published"
  | "dry_run_complete"
  | "failed";
export type RetweetStatus =
  | "scout_requested"
  | "pending_approval"
  | "approved"
  | "rejected"
  | "published"
  | "dry_run_complete"
  | "failed";
export type RetweetAction = "retweet" | "quote";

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

let dbInstance: Database.Database | undefined;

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
  `);
}

function nowIso(): string {
  return new Date().toISOString();
}

function rowToDraft(row: unknown): Draft {
  return row as Draft;
}

function rowToRetweetRequest(row: unknown): RetweetRequest {
  return row as RetweetRequest;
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

  openDb()
    .prepare(`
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
  recordEvent(null, "retweet.scout_requested", { requestId: request.id, chatId });
  return request;
}

export function getDraft(id: string): Draft | undefined {
  const row = openDb().prepare("SELECT * FROM drafts WHERE id = ?").get(id);
  return row ? rowToDraft(row) : undefined;
}

export function getRetweetRequest(id: string): RetweetRequest | undefined {
  const row = openDb().prepare("SELECT * FROM retweet_requests WHERE id = ?").get(id);
  return row ? rowToRetweetRequest(row) : undefined;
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
  const now = nowIso();
  openDb()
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
  recordEvent(id, "draft.edited", { risk, approval_reset: true, source });
  const draft = getDraft(id);
  if (!draft) {
    throw new Error(`Draft not found after update: ${id}`);
  }
  return draft;
}

export function setDraftTelegramMessage(id: string, chatId: string, messageId: number): void {
  openDb()
    .prepare("UPDATE drafts SET telegram_chat_id = ?, telegram_message_id = ?, updated_at = ? WHERE id = ?")
    .run(chatId, messageId, nowIso(), id);
}

export function setRetweetTelegramMessage(id: string, messageId: number): void {
  openDb()
    .prepare("UPDATE retweet_requests SET telegram_message_id = ?, updated_at = ? WHERE id = ?")
    .run(messageId, nowIso(), id);
}

export function setRetweetCandidate(id: string, input: RetweetCandidateInput): RetweetRequest {
  openDb()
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
  recordEvent(null, "retweet.candidate_selected", { requestId: id, tweetUrl: input.tweetUrl });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after candidate update: ${id}`);
  }
  return request;
}

export function retryRetweetScoutRequest(id: string): RetweetRequest {
  openDb()
    .prepare(`
      UPDATE retweet_requests
      SET status = 'scout_requested',
          fail_reason = NULL,
          updated_at = ?
      WHERE id = ?
    `)
    .run(nowIso(), id);
  recordEvent(null, "retweet.scout_retry_requested", { requestId: id });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after scout retry: ${id}`);
  }
  return request;
}

export function updateRetweetQuoteText(id: string, quoteText: string): RetweetRequest {
  openDb()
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
  recordEvent(null, "retweet.quote_text_updated", { requestId: id });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after quote update: ${id}`);
  }
  return request;
}

export function approveRetweetRequest(id: string, action: RetweetAction, quoteText?: string): RetweetRequest {
  openDb()
    .prepare(`
      UPDATE retweet_requests
      SET status = 'approved',
          action = ?,
          quote_text = COALESCE(?, quote_text),
          approved_at = ?,
          fail_reason = NULL,
          updated_at = ?
      WHERE id = ?
    `)
    .run(action, quoteText ?? null, nowIso(), nowIso(), id);
  recordEvent(null, "retweet.approved", { requestId: id, action });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after approval: ${id}`);
  }
  return request;
}

export function rejectRetweetRequest(id: string, reason?: string): RetweetRequest {
  openDb()
    .prepare("UPDATE retweet_requests SET status = 'rejected', fail_reason = ?, updated_at = ? WHERE id = ?")
    .run(reason ?? null, nowIso(), id);
  recordEvent(null, "retweet.rejected", { requestId: id, reason });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after rejection: ${id}`);
  }
  return request;
}

export function markRetweetFailed(id: string, reason: string): RetweetRequest {
  openDb()
    .prepare("UPDATE retweet_requests SET status = 'failed', fail_reason = ?, updated_at = ? WHERE id = ?")
    .run(reason, nowIso(), id);
  recordEvent(null, "retweet.failed", { requestId: id, reason });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after failure: ${id}`);
  }
  return request;
}

export function markRetweetPublished(id: string, status: "published" | "dry_run_complete", payload: unknown): RetweetRequest {
  openDb()
    .prepare("UPDATE retweet_requests SET status = ?, published_at = ?, updated_at = ?, fail_reason = NULL WHERE id = ?")
    .run(status, nowIso(), nowIso(), id);
  recordEvent(null, status === "published" ? "retweet.published" : "retweet.dry_run_complete", { requestId: id, ...((payload as object | null) ?? {}) });
  const request = getRetweetRequest(id);
  if (!request) {
    throw new Error(`Retweet request not found after publish: ${id}`);
  }
  return request;
}

export function approveDraft(id: string): Draft {
  openDb()
    .prepare("UPDATE drafts SET status = 'approved', approved_at = ?, updated_at = ?, fail_reason = NULL WHERE id = ?")
    .run(nowIso(), nowIso(), id);
  recordEvent(id, "draft.approved", {});
  const draft = getDraft(id);
  if (!draft) {
    throw new Error(`Draft not found after approval: ${id}`);
  }
  return draft;
}

export function rejectDraft(id: string, reason?: string): Draft {
  openDb()
    .prepare("UPDATE drafts SET status = 'rejected', fail_reason = ?, updated_at = ? WHERE id = ?")
    .run(reason ?? null, nowIso(), id);
  recordEvent(id, "draft.rejected", { reason });
  const draft = getDraft(id);
  if (!draft) {
    throw new Error(`Draft not found after rejection: ${id}`);
  }
  return draft;
}

export function markDraftFailed(id: string, reason: string): Draft {
  openDb()
    .prepare("UPDATE drafts SET status = 'failed', fail_reason = ?, updated_at = ? WHERE id = ?")
    .run(reason, nowIso(), id);
  recordEvent(id, "draft.failed", { reason });
  const draft = getDraft(id);
  if (!draft) {
    throw new Error(`Draft not found after failure: ${id}`);
  }
  return draft;
}

export function markDraftPublished(id: string, status: "published" | "dry_run_complete", payload: unknown): Draft {
  openDb()
    .prepare("UPDATE drafts SET status = ?, published_at = ?, updated_at = ?, fail_reason = NULL WHERE id = ?")
    .run(status, nowIso(), nowIso(), id);
  updatePostFingerprintStatus(id, status);
  recordEvent(id, status === "published" ? "draft.published" : "draft.dry_run_complete", payload);
  const draft = getDraft(id);
  if (!draft) {
    throw new Error(`Draft not found after publish: ${id}`);
  }
  return draft;
}

export function recordEvent(draftId: string | null, type: string, payload: unknown): void {
  openDb()
    .prepare("INSERT INTO events (id, draft_id, type, payload_json, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(randomUUID(), draftId, type, JSON.stringify(payload ?? {}), nowIso());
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
