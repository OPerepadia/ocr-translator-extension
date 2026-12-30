import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { chromium, firefox } from "@playwright/test";
import { transformWithOxc } from "vite";

const contentDir = new URL("../../../src/entrypoints/content/", import.meta.url);
const read = (name) => readFile(new URL(name, contentDir), "utf8");
const css = await read("style.css");
const { code } = await transformWithOxc(
  [
    "const t = (key: string) => key;",
    await read("icons.ts"),
    await read("canvas-sample.ts"),
    await read("image-picker.ts"),
    await read("overlay-layout.ts"),
    await read("image-rect.ts"),
    await read("image-hover-button.ts"),
  ]
    .join("\n")
    .replace(/^import .*;\n/gm, ""),
  "image-hover-button.ts",
);

// Blank images. The 20x10 one shows letterboxing.
const svg = (width, height) =>
  `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}'/%3E`;

// Hit testing and the button both lag the pointer by a frame.
const nextPaint = (page) =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );

for (const [name, browserType] of Object.entries({ chromium, firefox })) {
  test(`${name}: the hover button follows large images under the pointer`, async () => {
    const browser = await browserType.launch({
      headless: true,
      executablePath: process.env[`${name.toUpperCase()}_TEST_EXECUTABLE`],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 900 } });
      await page.setContent(`
        <body style="margin:0; height:3000px">
          <img id="big" src="${svg(10, 10)}" style="position:absolute; left:100px; top:150px; width:300px; height:260px">
          <img id="small" src="${svg(10, 10)}" style="position:absolute; left:500px; top:150px; width:190px; height:190px">
          <img id="wide" src="${svg(20, 10)}" style="position:absolute; left:100px; top:450px; width:520px; height:520px; object-fit:contain">
          <img id="screenshot" src="${svg(1080, 364)}" style="position:absolute; left:100px; top:1100px; width:510px; height:172px">
          <img id="strip" src="${svg(728, 90)}" style="position:absolute; left:20px; top:1300px; width:728px; height:90px">
          <img id="tall-screenshot" src="${svg(364, 1080)}" style="position:absolute; left:100px; top:1450px; width:172px; height:510px">
          <img id="tall-strip" src="${svg(90, 728)}" style="position:absolute; left:320px; top:1450px; width:90px; height:728px">
          <img id="preview" src="${svg(900, 1600)}" style="position:absolute; left:450px; top:1450px; width:152px; height:272px">
        </body>
      `);
      await page.addScriptTag({
        type: "module",
        content: `${code}
          const host = document.createElement("div");
          document.body.append(host);
          const shadow = host.attachShadow({ mode: "open" });
          const style = document.createElement("style");
          style.textContent = ${JSON.stringify(css)};
          const container = document.createElement("div");
          shadow.append(style, container);

          // The UI is mounted on the first hover.
          window.mounts = 0;
          window.mounted = false;
          window.paused = false;
          window.translated = [];
          window.stop = startImageHoverButton({
            getReadyUiRoot: () => (window.mounted ? container : undefined),
            getUiHost: () => host,
            mountUi: async () => {
              window.mounts += 1;
              window.mounted = true;
            },
            isPaused: () => window.paused,
            onTranslate: (image) => window.translated.push(image.id),
          });
          window.container = container;
        `,
      });
      await page.waitForFunction(() => Boolean(window.stop));
      const button = page.locator(".ocr-translate-image-button");

      await page.mouse.move(250, 250);
      await button.waitFor({ state: "visible" });
      assert.equal(await page.evaluate(() => window.mounts), 1);
      assert.deepEqual(await button.boundingBox(), { x: 360, y: 158, width: 32, height: 32 });
      assert.equal(await button.getAttribute("aria-label"), "contextTranslateImage");

      // The pointer can move onto the button without it going away.
      await page.mouse.move(376, 174);
      await nextPaint(page);
      assert.equal(await button.isVisible(), true);

      // Moving off the image, or onto a small one, hides it.
      await page.mouse.move(650, 400);
      await button.waitFor({ state: "hidden" });
      await page.mouse.move(250, 250);
      await button.waitFor({ state: "visible" });
      await page.mouse.move(550, 200);
      await button.waitFor({ state: "hidden" });

      // The button sits on the picture, not on the letterbox bars.
      await page.mouse.move(250, 700);
      await button.waitFor({ state: "visible" });
      assert.deepEqual(await button.boundingBox(), { x: 580, y: 588, width: 32, height: 32 });

      // Scrolling moves the button with the image.
      await page.mouse.move(250, 200);
      await page.evaluate(() => window.scrollTo(0, 100));
      await page.waitForFunction(
        () => document.querySelector("#big").getBoundingClientRect().top === 50,
      );
      await nextPaint(page);
      assert.deepEqual(await button.boundingBox(), { x: 360, y: 58, width: 32, height: 32 });

      // It goes off screen with the corner, and comes back with it.
      await page.evaluate(() => window.scrollTo(0, 250));
      await page.mouse.move(250, 50);
      await button.waitFor({ state: "hidden" });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.mouse.move(250, 250);
      await button.waitFor({ state: "visible" });

      // A page header over the corner hides it.
      await page.evaluate(() => {
        const header = document.createElement("header");
        header.style.cssText = "position:fixed; inset:0 0 auto; height:180px; background:#333";
        document.body.append(header);
      });
      await page.mouse.move(260, 260);
      await button.waitFor({ state: "hidden" });
      await page.evaluate(() => document.querySelector("header").remove());
      await page.mouse.move(250, 250);
      await button.waitFor({ state: "visible" });

      // Other extension UI under the pointer hides it.
      await page.evaluate(() => {
        const cover = document.createElement("div");
        cover.id = "cover";
        cover.style.cssText = "position:fixed; inset:0; z-index:2147483647";
        window.container.append(cover);
      });
      await page.mouse.move(260, 260);
      await button.waitFor({ state: "hidden" });
      await page.evaluate(() => window.container.querySelector("#cover").remove());
      await page.mouse.move(250, 250);
      await button.waitFor({ state: "visible" });

      // It stays hidden while paused.
      await page.evaluate(() => {
        window.paused = true;
      });
      await page.mouse.move(255, 255);
      await button.waitFor({ state: "hidden" });
      await page.evaluate(() => {
        window.paused = false;
      });
      await page.mouse.move(250, 250);
      await button.waitFor({ state: "visible" });

      // A click translates the image and hides the button until the pointer
      // leaves it.
      await button.click();
      assert.deepEqual(await page.evaluate(() => window.translated), ["big"]);
      await nextPaint(page);
      assert.equal(await button.isVisible(), false);
      await page.mouse.move(260, 260);
      await nextPaint(page);
      assert.equal(await button.isVisible(), false);
      await page.mouse.move(650, 400);
      await nextPaint(page);
      await page.mouse.move(250, 250);
      await button.waitFor({ state: "visible" });
      assert.deepEqual(await page.evaluate(() => window.translated), ["big"]);

      // A right-click hides it the same way, since the menu can translate
      // the image from a screenshot.
      await page.mouse.click(250, 250, { button: "right" });
      await nextPaint(page);
      assert.equal(await button.isVisible(), false);
      await page.mouse.move(260, 260);
      await nextPaint(page);
      assert.equal(await button.isVisible(), false);
      await page.mouse.move(650, 400);
      await nextPaint(page);
      await page.mouse.move(250, 250);
      await button.waitFor({ state: "visible" });

      // A wide, short screenshot gets the button. A thin strip does not.
      await page.evaluate(() => window.scrollTo(0, 1000));
      await page.mouse.move(250, 180);
      await button.waitFor({ state: "visible" });
      assert.deepEqual(await button.boundingBox(), { x: 570, y: 108, width: 32, height: 32 });
      await page.mouse.move(250, 345);
      await button.waitFor({ state: "hidden" });

      // Tall, narrow images follow the same rule.
      await page.mouse.move(200, 600);
      await button.waitFor({ state: "visible" });
      assert.deepEqual(await button.boundingBox(), { x: 232, y: 458, width: 32, height: 32 });
      await page.mouse.move(365, 600);
      await button.waitFor({ state: "hidden" });

      // So do smaller previews.
      await page.mouse.move(500, 600);
      await button.waitFor({ state: "visible" });
      assert.deepEqual(await button.boundingBox(), { x: 562, y: 458, width: 32, height: 32 });
      await page.evaluate(() => window.scrollTo(0, 0));

      // An empty canvas has no picture to translate.
      await page.evaluate(() => {
        document.querySelector("#wide").remove();
        const canvas = document.createElement("canvas");
        canvas.id = "canvas";
        canvas.width = 400;
        canvas.height = 300;
        canvas.style.cssText = "position:absolute; left:350px; top:260px; width:400px; height:600px";
        document.body.append(canvas);
      });
      await page.mouse.move(500, 500);
      await nextPaint(page);
      assert.equal(await button.isVisible(), false);

      // A single line on a large page, under a transparent input layer.
      await page.evaluate(() => {
        const canvas = document.querySelector("#canvas");
        canvas.width = 1600;
        canvas.height = 2400;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "white";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = "black";
        ctx.font = "52px sans-serif";
        ctx.fillText("SAMPLE", 142, 310);
        const layer = canvas.cloneNode();
        layer.id = "input";
        document.body.append(layer);
      });
      await nextPaint(page);
      await page.mouse.move(505, 505);
      await button.waitFor({ state: "visible" });
      await button.click();
      assert.deepEqual(await page.evaluate(() => window.translated), ["big", "canvas"]);

      // Stopping removes the button and the listeners.
      await page.evaluate(() => window.stop());
      assert.equal(await page.locator(".ocr-translate-image-button").count(), 0);
      await page.mouse.move(260, 260);
      await nextPaint(page);
      assert.equal(await page.locator(".ocr-translate-image-button").count(), 0);
      assert.equal(await page.evaluate(() => window.mounts), 1);
    } finally {
      await browser.close();
    }
  });
}
