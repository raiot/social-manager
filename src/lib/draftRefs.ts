import { createHash } from "node:crypto";
import {
  findDraftsByIdPrefix,
  findRetweetRequestsByIdPrefix,
  getDraft,
  getRetweetRequest,
  type Draft,
  type RetweetRequest,
} from "./db";

export interface ReferenceResolution<T> {
  item?: T;
  reference?: string;
  error?: string;
  reason?: "missing" | "too_short" | "ambiguous" | "not_found";
}

const uuidPattern = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const shortIdPattern = /\b[0-9a-f]{4,32}\b/i;

export function shortId(id: string): string {
  return id.slice(0, 8);
}

export function referenceHash(reference: string | undefined): string | undefined {
  if (!reference) {
    return undefined;
  }
  return createHash("sha256").update(reference).digest("hex").slice(0, 12);
}

export function extractReferenceToken(input: string): string | undefined {
  const normalized = input.trim();
  if (!normalized) {
    return undefined;
  }

  const uuid = normalized.match(uuidPattern)?.[0];
  if (uuid) {
    return uuid.toLowerCase();
  }

  const shortIdMatch = normalized.match(shortIdPattern)?.[0];
  return shortIdMatch?.toLowerCase();
}

export function splitReferenceAndRemainder(input: string): { reference?: string; remainder: string } {
  const trimmed = input.trim();
  const reference = extractReferenceToken(trimmed);
  if (!reference) {
    return { remainder: trimmed };
  }

  const index = trimmed.toLowerCase().indexOf(reference);
  if (index < 0) {
    return { reference, remainder: "" };
  }

  const remainder = `${trimmed.slice(0, index)} ${trimmed.slice(index + reference.length)}`
    .replace(/\s+/g, " ")
    .trim();
  return { reference, remainder };
}

export function resolveDraftReference(input: string): ReferenceResolution<Draft> {
  const reference = extractReferenceToken(input);
  if (!reference) {
    return { reason: "missing", error: "Missing draft id. Use /queue and send the first id on the line." };
  }

  const exact = getDraft(reference);
  if (exact) {
    return { item: exact, reference };
  }

  if (reference.length < 4) {
    return { reference, reason: "too_short", error: "Draft id is too short. Use at least 4 characters from /queue." };
  }

  const matches = findDraftsByIdPrefix(reference, 4);
  if (matches.length === 1) {
    return { item: matches[0], reference };
  }
  if (matches.length > 1) {
    return {
      reference,
      reason: "ambiguous",
      error: `Draft id prefix is ambiguous: ${matches.map((draft) => shortId(draft.id)).join(", ")}. Use more characters.`,
    };
  }

  return { reference, reason: "not_found", error: "Draft not found. Use /queue and approve one of the active ids." };
}

export function resolveRetweetReference(input: string): ReferenceResolution<RetweetRequest> {
  const reference = extractReferenceToken(input);
  if (!reference) {
    return { reason: "missing", error: "Missing retweet request id. Use /retweets and send the first id on the line." };
  }

  const exact = getRetweetRequest(reference);
  if (exact) {
    return { item: exact, reference };
  }

  if (reference.length < 4) {
    return { reference, reason: "too_short", error: "Retweet request id is too short. Use at least 4 characters from /retweets." };
  }

  const matches = findRetweetRequestsByIdPrefix(reference, 4);
  if (matches.length === 1) {
    return { item: matches[0], reference };
  }
  if (matches.length > 1) {
    return {
      reference,
      reason: "ambiguous",
      error: `Retweet request id prefix is ambiguous: ${matches.map((request) => shortId(request.id)).join(", ")}. Use more characters.`,
    };
  }

  return { reference, reason: "not_found", error: "Retweet request not found. Use /retweets and choose one of the active ids." };
}
