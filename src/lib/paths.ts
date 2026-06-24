import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export function rootPath(...parts: string[]): string {
  return path.join(projectRoot, ...parts);
}

export function resolveAppPath(configuredPath: string): string {
  return path.isAbsolute(configuredPath) ? configuredPath : rootPath(configuredPath);
}

export function dataPath(...parts: string[]): string {
  return path.join(process.env.SOCIAL_MANAGER_DATA_DIR ?? rootPath("data"), ...parts);
}

export function configPath(...parts: string[]): string {
  return path.join(process.env.SOCIAL_MANAGER_CONFIG_DIR ?? rootPath("config"), ...parts);
}

export function secretsPath(...parts: string[]): string {
  return path.join(process.env.SOCIAL_MANAGER_SECRETS_DIR ?? rootPath(".secrets"), ...parts);
}
