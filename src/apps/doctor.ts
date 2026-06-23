import fs from "node:fs";
import { configPath, dataPath, secretsPath } from "../lib/paths";
import { loadConstraints, loadPersonality, loadSchedule } from "../lib/config";
import { openDb } from "../lib/db";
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
}

main();
