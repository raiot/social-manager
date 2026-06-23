import { chromium } from "playwright";
import { dataPath } from "../lib/paths";

async function main(): Promise<void> {
  const context = await chromium.launchPersistentContext(dataPath("browser-profile"), {
    headless: false,
    viewport: { width: 1360, height: 900 },
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });

  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto("https://x.com/login", { waitUntil: "domcontentloaded" });

  console.log("Login browser is running. Use noVNC, log in to X, then stop the login service.");

  const close = async () => {
    await context.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void close());
  process.on("SIGTERM", () => void close());

  await new Promise(() => undefined);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
