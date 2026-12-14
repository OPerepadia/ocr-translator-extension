import { chromium, expect, test } from "@playwright/test";
import { resolve } from "node:path";
import en from "../../../src/public/_locales/en/messages.json" with { type: "json" };

declare const chrome: typeof import("wxt/browser").browser;

test("popup warns about a missing DeepL key and an open settings page shows the new provider", async () => {
  const extensionPath = resolve(".output/chrome-mv3");
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const context = await chromium.launchPersistentContext("", {
    ...(executablePath ? { executablePath } : { channel: "chromium" }),
    headless: true,
    args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const extensionUrl = `chrome-extension://${new URL(worker.url()).host}`;
    await worker.evaluate(() => chrome.storage.local.set({ uiLocale: "en" }));

    const options = await context.newPage();
    await options.goto(`${extensionUrl}/options.html`);
    const provider = options.locator('select[name="translationProvider"]');
    await expect(provider).toHaveValue("google");

    const popup = await context.newPage();
    await popup.goto(`${extensionUrl}/popup.html`);
    const warning = popup.locator("#provider-setup");
    await expect(warning).toBeHidden();
    await popup.locator('[aria-controls="translation-provider-choices"]').click();
    await popup.locator("label.settings-choice", { hasText: en.providerDeepL.message }).click();
    await expect(warning).toBeVisible();
    await expect(warning).toContainText(en.errorDeepLKeyRequired.message);

    // The settings page was open before the change, and now shows it.
    await expect(provider).toHaveValue("deepl");
  } finally {
    await context.close();
  }
});
