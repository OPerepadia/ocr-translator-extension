import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { chromium, firefox } from "@playwright/test";
import { transformWithOxc } from "vite";

const contentDir = new URL("../../../src/entrypoints/content/", import.meta.url);
const read = (name) => readFile(new URL(name, contentDir), "utf8");
const { code } = await transformWithOxc(
  [await read("overlay-layout.ts"), await read("image-rect.ts")]
    .join("\n")
    .replace(/^import [^;]*;\n/gm, ""),
  "image-rect.ts",
);

// A blank picture of the given size.
const svg = (width, height) =>
  `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}'/%3E`;

const round = (rect) =>
  rect && Object.fromEntries(Object.entries(rect).map(([key, value]) => [key, Math.round(value)]));

for (const [name, browserType] of Object.entries({ chromium, firefox })) {
  test(`${name}: finds the part of an image the page shows`, async () => {
    const browser = await browserType.launch({
      headless: true,
      executablePath: process.env[`${name.toUpperCase()}_TEST_EXECUTABLE`],
    });
    try {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
      await page.setContent(`
        <body style="margin:0">
          <!-- A row of images that scrolls sideways; only the first is in it. -->
          <div id="strip" style="position:absolute; left:20px; top:20px; width:300px; overflow-x:auto; display:flex">
            <img id="first" src="${svg(300, 100)}" style="flex:none; width:300px; height:100px">
            <img id="second" src="${svg(300, 100)}" style="flex:none; width:300px; height:100px">
          </div>
          <!-- Cover crops a square picture to a wide box. -->
          <img id="cover" src="${svg(200, 200)}"
            style="position:absolute; left:20px; top:200px; width:200px; height:100px; object-fit:cover">
          <!-- The parent hides overflow, but it is not where this image is placed from. -->
          <div style="position:relative; left:400px; top:200px; width:300px; height:300px">
            <div style="width:50px; height:50px; overflow:hidden">
              <img id="escaped" src="${svg(100, 100)}" style="position:absolute; left:0; top:0; width:100px; height:100px">
            </div>
          </div>
        </body>
      `);
      await page.addScriptTag({ type: "module", content: `${code}
        window.visible = (id) => visibleImageRect(document.getElementById(id));
        window.drawn = (id) => renderedImageRect(document.getElementById(id));
      ` });
      await page.waitForFunction(() => Boolean(window.visible));
      await page.waitForFunction(() =>
        [...document.images].every((image) => image.complete && image.naturalWidth > 0));
      const visible = async (id) => round(await page.evaluate((id) => window.visible(id), id));

      // The strip's scrollbar is not part of what it shows.
      const stripHeight = await page.evaluate(() => document.getElementById("strip").clientHeight);
      assert.deepEqual(await visible("first"), { x: 20, y: 20, width: 300, height: stripHeight });
      assert.equal(await visible("second"), undefined);
      await page.evaluate(() => { document.getElementById("strip").scrollLeft = 150; });
      assert.deepEqual(await visible("second"), { x: 170, y: 20, width: 150, height: stripHeight });

      // The picture reaches past the box, which shows its middle.
      assert.deepEqual(round(await page.evaluate(() => window.drawn("cover"))), {
        x: 20, y: 150, width: 200, height: 200,
      });
      assert.deepEqual(await visible("cover"), { x: 20, y: 200, width: 200, height: 100 });

      assert.deepEqual(await visible("escaped"), { x: 400, y: 200, width: 100, height: 100 });
    } finally {
      await browser.close();
    }
  });
}
