import type { DraftKind } from "./db";
import type { AppConstraints } from "./config";

export interface ReviewInput {
  kind: DraftKind;
  text: string;
  topic?: string;
  xTargetUrl?: string;
}

export interface ReviewResult {
  ok: boolean;
  risk: "low" | "blocked";
  issues: string[];
  checks: {
    length: number;
    maxLength: number;
    matchedForbiddenTopics: string[];
    matchedForbiddenPhrases: string[];
    matchedRegexes: string[];
    replyAllowed: boolean;
    targetAllowed: boolean;
  };
}

function includesNormalized(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

function compileBlockedRegex(pattern: string): RegExp {
  const source = pattern.startsWith("(?i)") ? pattern.slice(4) : pattern;
  return new RegExp(source, "i");
}

export function reviewDraft(input: ReviewInput, constraints: AppConstraints): ReviewResult {
  const textAndTopic = `${input.topic ?? ""}\n${input.text}`;
  const matchedForbiddenTopics = constraints.forbidden_topics.filter((topic) => includesNormalized(textAndTopic, topic));
  const matchedForbiddenPhrases = constraints.forbidden_phrases.filter((phrase) => includesNormalized(input.text, phrase));
  const invalidRegexes: string[] = [];
  const matchedRegexes = constraints.blocked_regexes.filter((pattern) => {
    try {
      return compileBlockedRegex(pattern).test(input.text);
    } catch {
      invalidRegexes.push(pattern);
      return false;
    }
  });

  const length = Array.from(input.text).length;
  const replyAllowed = input.kind !== "reply" || constraints.publishing.allow_replies;
  const targetAllowed =
    input.kind !== "reply" ||
    Boolean(input.xTargetUrl && constraints.publishing.allowed_x_url_prefixes.some((prefix) => input.xTargetUrl?.startsWith(prefix)));

  const issues: string[] = [];
  if (length > constraints.publishing.max_characters) {
    issues.push(`Text is ${length} characters; max is ${constraints.publishing.max_characters}.`);
  }
  for (const topic of matchedForbiddenTopics) {
    issues.push(`Forbidden topic matched: ${topic}`);
  }
  for (const phrase of matchedForbiddenPhrases) {
    issues.push(`Forbidden phrase matched: ${phrase}`);
  }
  for (const pattern of matchedRegexes) {
    issues.push(`Blocked regex matched: ${pattern}`);
  }
  for (const pattern of invalidRegexes) {
    issues.push(`Blocked regex is invalid: ${pattern}`);
  }
  if (!replyAllowed) {
    issues.push("Replies are disabled in config/constraints.yml.");
  }
  if (!targetAllowed) {
    issues.push("Reply target URL is not in the allowed X URL prefixes.");
  }

  return {
    ok: issues.length === 0,
    risk: issues.length === 0 ? "low" : "blocked",
    issues,
    checks: {
      length,
      maxLength: constraints.publishing.max_characters,
      matchedForbiddenTopics,
      matchedForbiddenPhrases,
      matchedRegexes,
      replyAllowed,
      targetAllowed,
    },
  };
}
