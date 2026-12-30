import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import test from "node:test";
import { Builder, Button, By, Key } from "selenium-webdriver";
import * as firefox from "selenium-webdriver/firefox.js";

// Firefox opens its menu on Shift+right-click without a contextmenu event, so
// the page script never sees which image was clicked. The overlay must still
// go over that image, not over the one translated before it.

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>
  body { margin: 0; background: #fff; }
  img { position: absolute; left: 100px; width: 500px; height: 260px; }
  #first { top: 20px; }
  #second { top: 340px; }
</style></head><body><img id="first"><img id="second">
<script>
  for (const [id, text] of [["first", "SAMPLE"], ["second", "OTHER"]]) {
    const canvas = document.createElement("canvas");
    canvas.width = 500;
    canvas.height = 260;
    const drawing = canvas.getContext("2d");
    drawing.fillStyle = "#eee";
    drawing.fillRect(0, 0, 500, 260);
    drawing.fillStyle = "black";
    drawing.font = "bold 72px sans-serif";
    drawing.fillText(text, 60, 150);
    document.getElementById(id).src = canvas.toDataURL("image/png");
  }
</script></body></html>`;

test("puts the overlay on the image picked with Shift+right-click", {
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
    .addArguments("-headless", "-width=1280", "-height=900")
    .setPreference(
      "extensions.webextensions.uuids",
      JSON.stringify({ [extensionId]: extensionUuid }),
    );
  if (process.env.FIREFOX_BIN) {
    options.setBinary(process.env.FIREFOX_BIN);
  }
  process.env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = "1";

  const server = createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(PAGE);
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));

  let driver;
  try {
    driver = await new Builder()
      .forBrowser("firefox")
      .setFirefoxOptions(options)
      .build();
    await driver.manage().setTimeouts({ pageLoad: 30_000, script: 30_000 });
    await driver.installAddon(extensionPath, true);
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
    // Same source and target language, so nothing is translated.
    await driver.executeAsyncScript(function () {
      const done = arguments[arguments.length - 1];
      browser.storage.local.set({
        uiLocale: "en",
        displayMode: "overlay",
        imageHoverButton: true,
        settings: {
          ocr: { providerId: "paddle", sourceLang: "en" },
          translation: { providerId: "google", targetLang: "en" },
        },
      }).then(() => done(), done);
    });

    await driver.switchTo().newWindow("tab");
    await driver.get(`http://127.0.0.1:${server.address().port}/`);
    const first = await driver.findElement(By.id("first"));
    const second = await driver.findElement(By.id("second"));

    // The button remembers the first image. Move until it shows, since the
    // content script may still be starting.
    let step = 0;
    await driver.wait(async () => {
      step += 1;
      await driver.actions().move({ origin: first, x: step % 20 }).perform();
      return driver.executeScript(() => {
        const button = document.querySelector("ocr-translate-ui")?.shadowRoot
          .querySelector(".ocr-translate-image-button");
        return Boolean(button && !button.hidden);
      });
    }, 10_000, "The image button should show");
    const ui = await driver.findElement(By.css("ocr-translate-ui")).getShadowRoot();
    const button = await ui.findElement(By.css(".ocr-translate-image-button"));
    await driver.actions().move({ origin: button }).click().perform();
    await waitForOverlay(driver, "SAMPLE");
    assert.deepEqual(await overlayBounds(driver), await bounds(driver, first));

    await driver.executeScript(() => {
      window.menuEvents = 0;
      document.addEventListener("contextmenu", () => window.menuEvents++, true);
    });
    await driver.actions()
      .keyDown(Key.SHIFT)
      .move({ origin: second })
      .press(Button.RIGHT)
      .release(Button.RIGHT)
      .keyUp(Key.SHIFT)
      .perform();
    await pickTranslateImage(driver);
    await waitForOverlay(driver, "OTHER");
    assert.equal(
      await driver.executeScript(() => window.menuEvents),
      0,
      "Shift+right-click should not reach the page",
    );
    assert.deepEqual(await overlayBounds(driver), await bounds(driver, second));
  } finally {
    await driver?.quit();
    await new Promise((closed) => server.close(closed));
  }
});

// Clicks "Translate this image" in the open browser menu.
async function pickTranslateImage(driver) {
  await driver.setContext(firefox.Context.CHROME);
  try {
    await driver.wait(async () => driver.executeScript(() => {
      const menu = document.getElementById("contentAreaContextMenu");
      const item = menu.querySelector('menuitem[id$="_translate-image"]');
      if (menu.state !== "open" || !item) {
        return false;
      }
      menu.activateItem(item);
      return true;
    }), 10_000, "The browser menu should offer to translate the image");
  } finally {
    await driver.setContext(firefox.Context.CONTENT);
  }
}

async function waitForOverlay(driver, text) {
  await driver.wait(async () => driver.executeScript((text) =>
    document.querySelector("ocr-translate-ui")?.shadowRoot
      .querySelector(".ocr-translate-overlay-frame-box")
      ?.textContent.includes(text),
  text), 30_000, `The overlay should show ${text}`);
}

function overlayBounds(driver) {
  return driver.executeScript(() => {
    const { x, y, width, height } = document.querySelector("ocr-translate-ui")
      .shadowRoot.querySelector(".ocr-translate-overlay-region")
      .getBoundingClientRect();
    return [x, y, width, height].map(Math.round);
  });
}

function bounds(driver, element) {
  return driver.executeScript((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return [x, y, width, height].map(Math.round);
  }, element);
}
