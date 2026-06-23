import fs from "node:fs";
import { secretsPath } from "./paths";

function envName(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

export function readSecret(name: string): string | undefined {
  const fromEnv = process.env[envName(name)];
  if (fromEnv?.trim()) {
    return fromEnv.trim();
  }

  const candidates = [
    secretsPath(name),
    secretsPath(envName(name)),
    secretsPath(name.toLowerCase()),
  ];

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) {
      continue;
    }
    const value = fs.readFileSync(candidate, "utf8").trim();
    if (value) {
      return value;
    }
  }

  return undefined;
}

export function requireSecret(name: string): string {
  const value = readSecret(name);
  if (!value) {
    throw new Error(`Missing secret: ${name}`);
  }
  return value;
}

export function readSecretList(name: string): string[] {
  const raw = readSecret(name);
  if (!raw) {
    return [];
  }
  return raw
    .split(/[\n,]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}
