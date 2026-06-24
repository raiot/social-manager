import fs from "node:fs";
import YAML from "yaml";
import { z } from "zod";
import { configPath } from "./paths";

const PublishingSchema = z.object({
  dry_run: z.boolean().default(false),
  publish_enabled: z.boolean().default(true),
  allow_replies: z.boolean().default(false),
  max_characters: z.number().int().positive().default(280),
  require_pre_publish_screenshot: z.boolean().default(true),
  headless: z.boolean().default(true),
  allowed_x_url_prefixes: z.array(z.string()).default(["https://x.com/", "https://twitter.com/"]),
});

const GenerationSchema = z.object({
  provider: z.enum(["fallback", "openai", "xai", "gemini"]).default("fallback"),
  model: z.string().default("gpt-4.1-mini"),
  temperature: z.number().min(0).max(2).default(0.7),
  reasoning_effort: z.enum(["none", "low", "medium", "high"]).optional(),
  max_output_tokens: z.number().int().positive().optional(),
});

const RetweetScoutSchema = z.object({
  timeline: z.enum(["following", "home"]).default("following"),
  sample_size: z.number().int().positive().max(20).default(5),
  candidate_scan_limit: z.number().int().positive().max(50).default(25),
  required_keywords: z.array(z.string()).default([]),
});

const BotMascotSchema = z.object({
  enabled: z.boolean().default(true),
  success_image_path: z.string().default("assets/bot-mascot/raptor-success.png"),
  failure_image_path: z.string().default("assets/bot-mascot/raptor-failure.png"),
  approved_image_path: z.string().default("assets/bot-mascot/raptor-approved-waiting.png"),
  rejected_image_path: z.string().default("assets/bot-mascot/raptor-rejected.png"),
  edit_image_path: z.string().default("assets/bot-mascot/raptor-edit.png"),
  suggest_image_path: z.string().default("assets/bot-mascot/raptor-suggest.png"),
  retry_image_path: z.string().default("assets/bot-mascot/raptor-retry.png"),
  scout_image_path: z.string().default("assets/bot-mascot/raptor-scouting.png"),
});

const ConstraintsSchema = z.object({
  forbidden_topics: z.array(z.string()).default([]),
  forbidden_phrases: z.array(z.string()).default([]),
  blocked_regexes: z.array(z.string()).default([]),
  hard_rules: z.array(z.string()).default([]),
  publishing: PublishingSchema.default({}),
  generation: GenerationSchema.default({}),
  retweets: RetweetScoutSchema.default({}),
  bot_mascot: BotMascotSchema.default({}),
});

const ScheduleWindowSchema = z.object({
  days: z.array(z.enum(["sun", "mon", "tue", "wed", "thu", "fri", "sat"])),
  at: z.array(z.string().regex(/^\d{2}:\d{2}$/)),
});

const ScheduleSchema = z.object({
  enabled: z.boolean().default(false),
  timezone: z.string().default("UTC"),
  approval_chat_id: z.string().default(""),
  windows: z.array(ScheduleWindowSchema).default([]),
  topics: z.array(z.string()).default([]),
});

export type AppConstraints = z.infer<typeof ConstraintsSchema>;
export type AppSchedule = z.infer<typeof ScheduleSchema>;

function readYamlFile(fileName: string): unknown {
  const fullPath = configPath(fileName);
  if (!fs.existsSync(fullPath)) {
    return {};
  }
  return YAML.parse(fs.readFileSync(fullPath, "utf8")) ?? {};
}

export function loadPersonality(): string {
  const fullPath = configPath("personality.md");
  if (!fs.existsSync(fullPath)) {
    return "";
  }
  return fs.readFileSync(fullPath, "utf8");
}

export function loadConstraints(): AppConstraints {
  return ConstraintsSchema.parse(readYamlFile("constraints.yml"));
}

export function loadSchedule(): AppSchedule {
  return ScheduleSchema.parse(readYamlFile("schedule.yml"));
}
