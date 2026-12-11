import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { Builder } from "selenium-webdriver";
import * as firefox from "selenium-webdriver/firefox.js";

// The toolbar mark shows on the tab whose page says it is busy, and on no
// other. This runs the built extension and sends the page's message from an
// extension page in a tab, which is where the marks are read too.

const MARK = "ON";

test("marks the toolbar icon of the tab that is translating", {
  timeout: 120_000,
}, async () => {
  const extensionPath = resolve(".output/firefox-mv3");
  const manifest = JSON.parse(
    await readFile(resolve(extensionPath, "manifest.json"), "utf8"),
  );
  const extensionId = manifest.browser_specific_settings.gecko.id;
  const extensionUuid = extensionId.slice(1, -1);
  const extensionUrl = `moz-extension://${extensionUuid}/popup.html`;
  const options = new firefox.Options()
    .addArguments("-headless")
    .setPreference(
      "extensions.webextensions.uuids",
      JSON.stringify({ [extensionId]: extensionUuid }),
    );
  if (process.env.FIREFOX_BIN) {
    options.setBinary(process.env.FIREFOX_BIN);
  }
  process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = "1";

  const driver = await new Builder()
    .forBrowser("firefox")
    .setFirefoxOptions(options)
    .build();

  try {
    await driver.manage().setTimeouts({ pageLoad: 30_000, script: 60_000 });
    await driver.installAddon(extensionPath, true);
    // The extension page is in a tab, so its messages carry the tab, as the
    // content script's do.
    await driver.setContext(firefox.Context.CHROME);
    await driver.executeScript(function (url) {
      gBrowser.selectedBrowser.loadURI(Services.io.newURI(url), {
        triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
      });
    }, extensionUrl);
    await driver.setContext(firefox.Context.CONTENT);
    await driver.wait(
      async () => (await driver.getCurrentUrl()) === extensionUrl,
      10_000,
    );

    const run = (body, ...args) =>
      driver.executeAsyncScript(new Function(body), ...args);
    // The mark of one tab, and the global one, which no tab may carry.
    const marks = async (tabId) =>
      run(
        `const done = arguments[arguments.length - 1];
         void Promise.all([
           browser.action.getBadgeText({ tabId: arguments[0] }),
           browser.action.getBadgeText({}),
         ]).then(([tab, global]) => done({ tab, global }), String);`,
        tabId,
      );
    const waitMark = async (tabId, expected) => {
      await driver.wait(async () => (await marks(tabId)).tab === expected, 10_000);
    };
    const setMark = (on) =>
      run(
        `const done = arguments[arguments.length - 1];
         void browser.runtime
           .sendMessage({ type: "SET_TOOLBAR_MARK", on: arguments[0] })
           .then(() => done(true), String);`,
        on,
      );
    const [ownTab] = await run(
      `const done = arguments[arguments.length - 1];
       void browser.tabs
         .query({ active: true, currentWindow: true })
         .then((tabs) => done(tabs.map((tab) => tab.id)), String);`,
    );
    // Another tab, to read a mark next to the one that belongs to this page.
    const otherTab = await run(
      `const done = arguments[arguments.length - 1];
       void browser.tabs
         .create({ url: arguments[0] })
         .then((tab) => done(tab.id), String);`,
      extensionUrl,
    );

    assert.deepEqual(await marks(ownTab), { tab: "", global: "" });
    assert.deepEqual(await marks(otherTab), { tab: "", global: "" });

    await setMark(true);
    await waitMark(ownTab, MARK);
    assert.deepEqual(await marks(otherTab), { tab: "", global: "" });

    const colors = await run(
      `const done = arguments[arguments.length - 1];
       void Promise.all([
         browser.action.getBadgeBackgroundColor({}),
         browser.action.getBadgeTextColor({}),
       ]).then(done, String);`,
    );
    assert.deepEqual(colors, [
      [62, 123, 214, 255],
      [255, 255, 255, 255],
    ]);

    await setMark(false);
    await waitMark(ownTab, "");
  } finally {
    await driver.quit();
  }
});