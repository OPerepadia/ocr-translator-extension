import { chromium, expect, test } from "@playwright/test";
import { resolve } from "node:path";
import type { Settings } from "../../../src/shared/types";
import en from "../../../src/public/_locales/en/messages.json" with { type: "json" };

declare const chrome: typeof import("wxt/browser").browser;

test("saves DeepL plan and key and refreshes the cached provider when settings change", async () => {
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
    await worker.evaluate(async () => {
      // A non-English target, so the English sample text is always translated.
      await chrome.storage.local.set({
        uiLocale: "en",
        settings: {
          ocr: { providerId: "paddle", sourceLang: "auto" },
          translation: { providerId: "google", targetLang: "uk" },
        },
      });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if (String(url).includes("deepl.com/v2/translate")) {
          const request = JSON.parse(String(init?.body));
          const key = new Headers(init?.headers).get("Authorization");
          return Response.json({ translations: request.text.map(() => ({
            text: `${new URL(String(url)).host}|${key}`,
            detected_source_language: "EN",
          })) });
        }
        return originalFetch(url, init);
      };
    });
    const usageRequests: string[] = [];
    await context.route("**/v2/usage", (route) => {
      const request = route.request();
      const auth = request.headers().authorization;
      usageRequests.push(`${new URL(request.url()).host}|${auth}`);
      return auth === "DeepL-Auth-Key replacement-key:fx"
        ? route.fulfill({ json: { character_count: 0, character_limit: 500000 } })
        : route.fulfill({ status: 403, json: { message: "Forbidden" } });
    });
    const options = await context.newPage();
    await options.goto(`${extensionUrl}/options.html#translation`);
    const providerField = options.locator("label.field", {
      has: options.locator('select[name="translationProvider"]'),
    });
    const chooseProvider = async (name: string) => {
      await providerField.getByRole("button", { expanded: false }).click();
      await providerField.getByRole("option", { name }).click();
    };
    const plan = options.locator('select[name="deeplPlan"]');
    const key = options.locator('input[name="deeplApiKey"]');
    await chooseProvider(en.providerDeepL.message);
    await expect(options.locator(".deepl-settings")).toBeVisible();
    await expect(options.locator(".llm-settings")).toBeHidden();
    await expect(plan).toHaveValue("free");
    await expect(key).toHaveAttribute("type", "password");
    await key.fill("fictional-key");
    await key.blur();
    const stored = () => worker.evaluate(async () =>
      ((await chrome.storage.local.get("settings")).settings as Settings).translation.deepl,
    );
    await expect.poll(stored).toEqual({ apiKey: "fictional-key", plan: "free" });
    const keyStatus = options.locator(".deepl-key-status");
    await expect(keyStatus).toHaveText(en.errorDeepLAuth.message);
    await expect(keyStatus).toHaveClass(/is-error/);
    expect(usageRequests).toContain("api-free.deepl.com|DeepL-Auth-Key fictional-key");
    // Keep the saved target language: a new one would reload this page.
    const translate = () => options.evaluate(async () => chrome.runtime.sendMessage({
      type: "RETRANSLATE_REQUEST", requestId: crypto.randomUUID(),
      text: "Sample text for translation",
      targetLang: ((await chrome.storage.local.get("settings")).settings as Settings).translation.targetLang,
    }));
    expect((await translate()).value.translation.text).toBe("api-free.deepl.com|DeepL-Auth-Key fictional-key");
    await plan.selectOption("pro");
    await key.fill("replacement-key:fx");
    await key.blur();
    await expect.poll(stored).toEqual({ apiKey: "replacement-key:fx", plan: "pro" });
    await expect(keyStatus).toHaveText(en.commonConnected.message);
    await expect(keyStatus).toHaveClass(/is-success/);
    expect(usageRequests).toContain("api.deepl.com|DeepL-Auth-Key replacement-key:fx");
    await key.press("End");
    await key.press("x");
    await expect(keyStatus).toBeHidden();
    await key.press("Backspace");
    await key.blur();
    await expect(keyStatus).toBeVisible();
    await expect(keyStatus).toHaveText(en.commonConnected.message);
    expect((await translate()).value.translation.text).toBe("api.deepl.com|DeepL-Auth-Key replacement-key:fx");
    await chooseProvider(en.providerGoogle.message);
    await expect(options.locator(".deepl-settings")).toBeHidden();
    await chooseProvider(en.providerDeepL.message);
    await expect(plan).toHaveValue("pro");
    await options.reload();
    await expect(plan).toHaveValue("pro");
    await expect(key).toHaveValue("replacement-key:fx");
    await expect(options.locator('select[name="targetLang"] option[value="en-GB"]')).toHaveCount(1);
    await expect(options.locator('select[name="targetLang"] option[value="am"]')).toHaveCount(0);
    const popup = await context.newPage();
    await popup.goto(`${extensionUrl}/popup.html`);
    await expect(popup.locator('#translation-provider')).toHaveValue("deepl");
    await expect(popup.locator('#translation-provider option[value="deepl"]')).toHaveText(en.providerDeepL.message);
  } finally {
    await context.close();
  }
});
