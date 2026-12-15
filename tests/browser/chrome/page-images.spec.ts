import { chromium, expect, test, type Page } from "@playwright/test";
import { resolve } from "node:path";
import type { Settings } from "../../../src/shared/types";

// "Translate all images" reads every large image, draws a translation over
// each, and keeps the controls for all of them in one bar.

declare const chrome: typeof import("wxt/browser").browser;

const PAGE_URL = "http://page.test/";
const IMAGE_URL = "http://images.test/";

async function drawText(page: Page, lines: string[]): Promise<Buffer> {
  const data = await page.evaluate((text) => {
    const canvas = document.createElement("canvas");
    canvas.width = 600;
    canvas.height = 300;
    const drawing = canvas.getContext("2d")!;
    drawing.fillStyle = "white";
    drawing.fillRect(0, 0, 600, 300);
    drawing.fillStyle = "black";
    drawing.font = "bold 72px sans-serif";
    text.forEach((line, index) => drawing.fillText(line, 50, 120 + index * 110));
    return canvas.toDataURL("image/png");
  }, lines);
  return Buffer.from(data.split(",")[1]!, "base64");
}

// The extension, with a stand-in translator that answers with the target
// language, then the text.
async function launch() {
  const extensionPath = resolve(".output/chrome-mv3");
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const context = await chromium.launchPersistentContext("", {
    ...(executablePath ? { executablePath } : { channel: "chromium" }),
    headless: true,
    viewport: { width: 1280, height: 720 },
    args: [
      `--disable-extensions-except=${extensionPath}`,
      `--load-extension=${extensionPath}`,
    ],
  });
  const worker =
    context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  await worker.evaluate(async () => {
    await chrome.storage.local.set({
      uiLocale: "en",
      defaultOverlayMode: "translation",
      settings: {
        ocr: { providerId: "paddle", sourceLang: "en" },
        translation: {
          providerId: "deepl",
          targetLang: "de",
          deepl: { apiKey: "fictional-key:fx", plan: "free" },
        },
      },
    });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("/v2/translate")) {
        const request = JSON.parse(String(init?.body));
        // French is slow, so the tests can see an image while it is translated.
        if (request.target_lang === "FR") {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        return Response.json({
          translations: request.text.map((text: string) => ({
            text: `${request.target_lang} ${text}`,
            detected_source_language: "EN",
          })),
        });
      }
      return originalFetch(url, init);
    };
  });
  return { context, worker };
}

test("translates every large image and controls them from one bar", async () => {
  const { context, worker } = await launch();

  try {
    const page = await context.newPage();
    const images: Record<string, Buffer> = {
      "first.png": await drawText(page, ["HELLO"]),
      "second.png": await drawText(page, ["GOOD", "MORNING"]),
      "third.png": await drawText(page, ["SAMPLE"]),
      "blank.png": await drawText(page, []),
    };
    await context.route(`${IMAGE_URL}*`, (route) =>
      route.fulfill({
        contentType: "image/png",
        body: images[new URL(route.request().url()).pathname.slice(1)],
      }),
    );
    // The third image starts two screens down; the icon is under 250 px. The
    // blurred copy is a backdrop, as galleries put behind the sharp picture.
    await context.route(PAGE_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><body style="margin:0; height:3000px; background:#fff">
          <img id="first" src="${IMAGE_URL}first.png"
            style="position:absolute; left:40px; top:40px; width:400px; height:260px">
          <img id="second" src="${IMAGE_URL}second.png"
            style="position:absolute; left:500px; top:40px; width:400px; height:260px">
          <img id="blank" src="${IMAGE_URL}blank.png"
            style="position:absolute; left:40px; top:320px; width:400px; height:260px">
          <img id="icon" src="${IMAGE_URL}first.png"
            style="position:absolute; left:500px; top:320px; width:200px; height:200px">
          <img id="blurred" src="${IMAGE_URL}second.png"
            style="position:absolute; left:760px; top:320px; width:400px; height:260px; filter:blur(8px)">
          <img id="third" src="${IMAGE_URL}third.png"
            style="position:absolute; left:40px; top:2200px; width:400px; height:260px">
        </body>`,
      }),
    );

    await page.goto(PAGE_URL);
    await expect(page.locator("#third")).toHaveJSProperty("naturalWidth", 600);
    await expect(page.locator("#blurred")).toHaveJSProperty("naturalWidth", 600);
    // Let the content script finish starting.
    await page.waitForTimeout(500);
    await worker.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.tabs.sendMessage(tab!.id!, { type: "START_PAGE_IMAGES" }, { frameId: 0 });
    }, PAGE_URL);

    const bar = page.locator(".ocr-translate-page-bar");
    await expect(bar).toContainText("Images translated: 4 of 4", { timeout: 60_000 });
    // The bar shows a short count; the sentence is its tooltip and is read out.
    await expect(bar.locator(".ocr-translate-page-bar-count")).toHaveText("4/4");
    await expect(bar.locator(".ocr-translate-page-bar-status")).toHaveAttribute(
      "title",
      "Images translated: 4 of 4",
    );
    await expect(bar.getByRole("status")).toHaveText("Images translated: 4 of 4");
    // An arrow leads from the source language to the target.
    await expect(bar.locator(".ocr-translate-page-bar-pickers")).toContainText("→");

    // Cards are drawn near the view; the far image waits for a scroll.
    const cards = page.locator(".ocr-translate-overlay-translation-box");
    await expect(cards.filter({ hasText: /DE HELLO/ })).toHaveCount(1);
    await expect(cards.filter({ hasText: /DE GOOD/ })).toHaveCount(1);
    await expect(cards.filter({ hasText: /DE SAMPLE/ })).toHaveCount(0);
    await page.evaluate(() => window.scrollTo(0, 1900));
    await expect(cards.filter({ hasText: /DE SAMPLE/ })).toBeVisible();
    const third = await page.locator("#third").boundingBox();
    const card = await cards.filter({ hasText: /DE SAMPLE/ }).boundingBox();
    expect(card!.y).toBeGreaterThanOrEqual(third!.y);
    expect(card!.y + card!.height).toBeLessThanOrEqual(third!.y + third!.height);
    await page.evaluate(() => window.scrollTo(0, 0));

    // Shift shows the originals on every image.
    await page.keyboard.press("Shift");
    await expect(cards.filter({ hasText: /DE HELLO/ })).toBeHidden();
    await page.keyboard.press("Shift");
    await expect(cards.filter({ hasText: /DE HELLO/ })).toBeVisible();
    // A Shift+click leaves the view alone.
    await page.keyboard.down("Shift");
    await page.mouse.click(20, 1000);
    await page.keyboard.up("Shift");
    await page.waitForTimeout(100);
    await expect(cards.filter({ hasText: /DE HELLO/ })).toBeVisible();

    // Selecting a region hides them, so its screenshot does not read them.
    const layer = page.locator(".ocr-translate-page-images");
    await worker.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.tabs.sendMessage(tab!.id!, { type: "START_SELECTION" }, { frameId: 0 });
    }, PAGE_URL);
    await expect(page.locator(".ocr-translate-selection-overlay")).toBeVisible();
    await expect(layer).toHaveCSS("visibility", "hidden");
    await page.keyboard.press("Escape");
    await expect(page.locator(".ocr-translate-selection-overlay")).toHaveCount(0);
    await expect(layer).toHaveCSS("visibility", "visible");

    // A new target language translates every image again.
    await bar.getByRole("button", { name: /German/ }).click();
    await bar.getByRole("option", { name: /French/ }).click();
    // An image being read shows only a small spinner. Screen readers skip it;
    // the bar reports the progress.
    const loading = page.locator(".ocr-translate-page-image-status.is-loading").first();
    await expect(loading).toBeVisible();
    await expect(loading).toHaveText("");
    await expect(loading).toHaveAttribute("aria-hidden", "true");
    expect((await loading.boundingBox())!.width).toBeLessThan(40);
    await expect(cards.filter({ hasText: /FR HELLO/ })).toBeVisible({ timeout: 30_000 });
    await expect(cards.filter({ hasText: /FR GOOD/ })).toBeVisible();
    expect(
      await worker.evaluate(
        async () =>
          ((await chrome.storage.local.get("settings")).settings as Settings).translation
            .targetLang,
      ),
    ).toBe("fr");

    // A new source language reads every image again, and is saved.
    await bar.getByRole("button", { name: /English/ }).click();
    await bar.getByRole("option", { name: /^German/ }).click();
    await expect(page.locator(".ocr-translate-page-image-status.is-loading").first())
      .toBeVisible();
    await expect(bar).toContainText("Images translated: 4 of 4", { timeout: 60_000 });
    await expect(cards.filter({ hasText: /FR HELLO/ })).toBeVisible();
    expect(
      await worker.evaluate(
        async () =>
          ((await chrome.storage.local.get("settings")).settings as Settings).ocr
            .sourceLang,
      ),
    ).toBe("de");

    // An image that shows another picture is read again.
    await page.evaluate((url) => {
      document.querySelector<HTMLImageElement>("#first")!.src = url;
    }, `${IMAGE_URL}third.png`);
    await expect(cards.filter({ hasText: /FR SAMPLE/ })).toBeVisible({ timeout: 30_000 });
    await expect(cards.filter({ hasText: /FR HELLO/ })).toHaveCount(0);
    await expect(bar).toContainText("Images translated: 4 of 4", { timeout: 60_000 });

    // Images have no buttons of their own; the bar holds every control.
    await page.mouse.move(150, 200);
    await page.waitForTimeout(200);
    await expect(page.locator(".ocr-translate-image-button")).toBeHidden();

    // The bar can be dragged out of its corner and stays where it is put.
    const handle = bar.getByRole("button", { name: "Move toolbar" });
    const drag = async (dx: number, dy: number): Promise<void> => {
      const grip = (await handle.boundingBox())!;
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(grip.x + grip.width / 2 + dx, grip.y + grip.height / 2 + dy, {
        steps: 5,
      });
      await page.mouse.up();
    };
    const corner = (await bar.boundingBox())!;
    await drag(-300, -200);
    const moved = (await bar.boundingBox())!;
    expect(Math.round(moved.x - corner.x)).toBe(-300);
    expect(Math.round(moved.y - corner.y)).toBe(-200);
    await page.evaluate(() => window.scrollTo(0, 400));
    await page.waitForTimeout(100);
    expect(await bar.boundingBox()).toEqual(moved);
    await page.evaluate(() => window.scrollTo(0, 0));
    // It keeps its distance from the nearest corner when the window shrinks.
    await page.setViewportSize({ width: 1080, height: 620 });
    await expect.poll(async () => Math.round((await bar.boundingBox())!.x - moved.x)).toBe(-200);
    expect(Math.round((await bar.boundingBox())!.y - moved.y)).toBe(-100);
    await page.setViewportSize({ width: 1280, height: 720 });
    await expect.poll(async () => Math.round((await bar.boundingBox())!.x - moved.x)).toBe(0);
    // It cannot leave the window.
    await drag(-5000, -5000);
    const edge = (await bar.boundingBox())!;
    expect(edge.x).toBe(8);
    expect(edge.y).toBe(8);
    await expect
      .poll(() =>
        worker.evaluate(
          async () => (await chrome.storage.local.get("pageBarPosition")).pageBarPosition,
        ),
      )
      .toEqual({ right: false, bottom: false, x: 0, y: 0 });

    // Closing removes everything.
    const closeButton = bar.getByRole("button", { name: "Stop translation and close overlay" });
    await closeButton.click();
    await expect(bar).toHaveCount(0);
    await expect(cards).toHaveCount(0);

    // The next session puts the bar where it was left.
    await worker.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.tabs.sendMessage(tab!.id!, { type: "START_PAGE_IMAGES" }, { frameId: 0 });
    }, PAGE_URL);
    // Polled, since the bar scales in.
    await expect.poll(() => bar.boundingBox()).toMatchObject({ x: 8, y: 8 });
    await closeButton.click();
    await expect(bar).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("waits for canvases to settle, reads one screen ahead and follows page turns", async () => {
  const { context, worker } = await launch();
  try {
    const page = await context.newPage();
    const image = await drawText(page, ["TEST"]);
    await context.route(IMAGE_URL, (route) =>
      route.fulfill({ contentType: "image/png", body: image }),
    );
    await context.route(PAGE_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><body style="margin:0; height:2100px">
          <canvas id="page" width="600" height="300"></canvas>
          <canvas id="layer" width="620" height="320" style="position:absolute; inset:0 auto auto 0"></canvas>
          <canvas id="moving" width="600" height="300"></canvas>
          <canvas id="blocked" width="600" height="300"></canvas>
          <canvas id="next" width="600" height="300" style="position:absolute; left:0; top:1000px"></canvas>
          <canvas id="later" width="600" height="300" style="position:absolute; left:0; top:1700px"></canvas>
        </body>`,
      }),
    );
    await page.goto(PAGE_URL);
    const paint = (id: string, text: string) => page.evaluate(([id, text]) => {
      const canvas = document.querySelector<HTMLCanvasElement>(id)!;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, 600, 300);
      ctx.fillStyle = "black";
      ctx.font = "bold 72px sans-serif";
      ctx.fillText(text, 50, 120);
    }, [id, text]);
    await paint("#later", "THIRD");
    await paint("#moving", "MOVING");
    await page.evaluate(async (url) => {
      // The browser blocks pixel access after drawing a cross-origin image.
      const image = new Image();
      image.src = url;
      await image.decode();
      const blocked = document.querySelector<HTMLCanvasElement>("#blocked")!;
      blocked.getContext("2d")!.drawImage(image, 0, 0);
      const ctx = document.querySelector<HTMLCanvasElement>("#moving")!.getContext("2d")!;
      let tick = 0;
      setInterval(() => {
        ctx.fillStyle = `rgb(${++tick % 256}, 0, 0)`;
        ctx.fillRect(0, 200, 600, 50);
      }, 60);
    }, IMAGE_URL);
    await page.waitForTimeout(500);
    const send = (type: string) => worker.evaluate(async ({ url, type }) => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.tabs.sendMessage(tab!.id!, { type }, { frameId: 0 });
    }, { url: PAGE_URL, type });
    await send("START_PAGE_IMAGES");
    const bar = page.locator(".ocr-translate-page-bar");
    const cards = page.locator(".ocr-translate-overlay-translation-box");
    await expect(bar).toContainText("No images to translate");
    await page.waitForTimeout(1200);
    await expect(bar).toContainText("No images to translate");

    // The next page is read before scrolling. The third is still too far away.
    await paint("#next", "GOOD");
    await expect(cards.filter({ hasText: /DE GOOD/ })).toHaveCount(1, { timeout: 30_000 });
    await expect(page.locator("#next")).not.toBeInViewport();
    await expect(bar).toContainText("Images translated: 1 of 1");

    // A page already read off screen is checked again when it comes into view.
    await paint("#next", "SECOND");
    await paint("#page", "HELLO");
    await expect(cards.filter({ hasText: /DE HELLO/ })).toBeVisible({ timeout: 30_000 });

    // Painting over the page hides the cards. Clearing the layer reveals them.
    const layer = page.locator("#layer");
    await layer.evaluate((canvas: HTMLCanvasElement) =>
      canvas.getContext("2d")!.fillRect(0, 0, canvas.width, canvas.height),
    );
    await expect(cards.filter({ hasText: /DE HELLO/ })).toBeHidden();
    await layer.evaluate((canvas: HTMLCanvasElement) =>
      canvas.getContext("2d")!.clearRect(0, 0, canvas.width, canvas.height),
    );
    await expect(cards.filter({ hasText: /DE HELLO/ })).toBeVisible();

    await paint("#page", "SAMPLE");
    await expect(cards.filter({ hasText: /DE SAMPLE/ })).toBeVisible({ timeout: 30_000 });
    await expect(cards.filter({ hasText: /DE HELLO/ })).toHaveCount(0);
    await expect(cards.filter({ hasText: /DE GOOD/ })).toHaveCount(1);
    await expect(bar).toContainText("Images translated: 2 of 2");
    await page.evaluate(() => window.scrollTo(0, 900));
    await expect(cards.filter({ hasText: /DE GOOD/ })).toHaveCount(0);
    await expect(cards.filter({ hasText: /DE SECOND/ })).toBeVisible({ timeout: 30_000 });
    await expect(cards.filter({ hasText: /DE THIRD/ })).toHaveCount(1, { timeout: 30_000 });
    await expect(page.locator("#later")).not.toBeInViewport();
    await expect(bar).toContainText("Images translated: 3 of 3");

    await send("STOP_PAGE_IMAGES");
    await expect(cards).toHaveCount(0);
    await send("START_SELECTION");
    await page.locator(".ocr-translate-selection-overlay").waitFor();
    await page.mouse.move(200, 200);
    await expect(page.locator(".ocr-translate-image-picker-frame")).toBeVisible();
    await page.mouse.click(200, 200);
    await expect(cards.filter({ hasText: /DE SECOND/ })).toBeVisible({ timeout: 30_000 });

    // Only a manual click can fall back to a screenshot.
    await page.evaluate(() => window.scrollTo(0, 0));
    await send("START_SELECTION");
    await page.locator(".ocr-translate-selection-overlay").waitFor();
    await page.mouse.click(200, 450);
    await expect(cards.filter({ hasText: /DE TEST/ })).toBeVisible({ timeout: 30_000 });
  } finally {
    await context.close();
  }
});

// A 1x1 picture, as lazy-loading pages show before the real one.
const PLACEHOLDER =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

test("reads the images on screen and twenty more, then waits for a scroll", async () => {
  const { context, worker } = await launch();

  try {
    const page = await context.newPage();
    const images: Record<string, Buffer> = {
      "first.png": await drawText(page, ["HELLO"]),
      "blank.png": await drawText(page, []),
    };
    await context.route(`${IMAGE_URL}*`, (route) =>
      route.fulfill({
        contentType: "image/png",
        body: images[new URL(route.request().url()).pathname.slice(1)],
      }),
    );
    // One image on screen and twenty-two below it, one per screen. Next to
    // each is a placeholder, which is neither read nor counted.
    const below = Array.from(
      { length: 22 },
      (_, index) => `<img src="${IMAGE_URL}blank.png"
        style="position:absolute; left:40px; top:${800 + index * 720}px; width:400px; height:260px">
        <img src="${PLACEHOLDER}"
        style="position:absolute; left:500px; top:${800 + index * 720}px; width:400px; height:260px">`,
    ).join("");
    await context.route(PAGE_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><body style="margin:0; height:17000px; background:#fff">
          <img src="${IMAGE_URL}first.png"
            style="position:absolute; left:40px; top:40px; width:400px; height:260px">
          <img id="placeholder" src="${PLACEHOLDER}"
            style="position:absolute; left:500px; top:40px; width:400px; height:260px">
          ${below}
        </body>`,
      }),
    );
    await page.goto(PAGE_URL);
    await page.waitForFunction(() =>
      [...document.images].every((image) => image.complete && image.naturalWidth > 0));
    // Let the content script finish starting.
    await page.waitForTimeout(500);
    await worker.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.tabs.sendMessage(tab!.id!, { type: "START_PAGE_IMAGES" }, { frameId: 0 });
    }, PAGE_URL);

    const bar = page.locator(".ocr-translate-page-bar");
    // While it waits, the bar keeps its count, and the icon shows in place of
    // the spinner.
    const spinner = bar.locator(".ocr-translate-overlay-spinner");
    await expect(bar).toContainText("Translating images: 21 of 23", { timeout: 60_000 });
    await expect(bar.locator(".ocr-translate-page-bar-count")).toHaveText("21/23");
    await expect(spinner).toBeHidden();
    await expect(bar.locator(".ocr-translate-page-bar-icon")).toBeVisible();
    await page.waitForTimeout(2000);
    await expect(bar).toContainText("Translating images: 21 of 23");

    // Scrolling down brings the last two within reach.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(bar).toContainText("Images translated: 23 of 23", { timeout: 60_000 });

    // The page swaps in the real picture, which is then read.
    await page.evaluate((url) => {
      window.scrollTo(0, 0);
      document.querySelector<HTMLImageElement>("#placeholder")!.src = url;
    }, `${IMAGE_URL}first.png`);
    await expect(bar).toContainText("Images translated: 24 of 24", { timeout: 60_000 });
    await expect(
      page.locator(".ocr-translate-overlay-translation-box").filter({ hasText: /DE HELLO/ }),
    ).toHaveCount(2);
  } finally {
    await context.close();
  }
});

test("shows cards only on the part of an image the page shows", async () => {
  const { context, worker } = await launch();

  try {
    const page = await context.newPage();
    const images: Record<string, Buffer> = {
      "first.png": await drawText(page, ["HELLO"]),
      "second.png": await drawText(page, ["SAMPLE"]),
    };
    await context.route(`${IMAGE_URL}*`, (route) =>
      route.fulfill({
        contentType: "image/png",
        body: images[new URL(route.request().url()).pathname.slice(1)],
      }),
    );
    // A row of images that scrolls sideways, with room for one at a time.
    await context.route(PAGE_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><body style="margin:0; background:#fff">
          <div id="strip" style="position:absolute; left:200px; top:40px; width:400px;
            display:flex; overflow-x:auto; scrollbar-width:none">
            <img src="${IMAGE_URL}first.png" style="flex:none; width:400px; height:260px">
            <img src="${IMAGE_URL}second.png" style="flex:none; width:400px; height:260px">
          </div>
        </body>`,
      }),
    );
    await page.goto(PAGE_URL);
    await page.waitForFunction(() =>
      [...document.images].every((image) => image.complete && image.naturalWidth > 0));
    // Let the content script finish starting.
    await page.waitForTimeout(500);
    await worker.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.tabs.sendMessage(tab!.id!, { type: "START_PAGE_IMAGES" }, { frameId: 0 });
    }, PAGE_URL);
    await expect(page.locator(".ocr-translate-page-bar")).toContainText(
      "Images translated: 2 of 2",
      { timeout: 60_000 },
    );

    const cards = page.locator(".ocr-translate-overlay-translation-box");
    const hello = cards.filter({ hasText: /DE HELLO/ });
    const sample = cards.filter({ hasText: /DE SAMPLE/ });
    // Whether the pointer would find the card at a point. A clipped part of a
    // card is not on show, and the pointer does not find it there either.
    const cardAt = (x: number, y: number) =>
      page.evaluate(
        ([x, y]) =>
          document
            .querySelector("ocr-translate-ui")!
            .shadowRoot!.elementsFromPoint(x!, y!)
            .find((element) => element.closest(".ocr-translate-overlay-translation-box"))
            ?.textContent ?? "",
        [x, y],
      );
    const middle = async (card: typeof hello) => {
      const box = (await card.boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
    };

    // The second image is out of the strip, so its card is not on show.
    await expect(hello).toBeVisible();
    const first = await middle(hello);
    expect(await cardAt(first.x, first.y)).toContain("DE HELLO");
    await expect(sample).toBeHidden();

    // Scrolled half way, the first card is cut at the strip's left edge.
    await page.evaluate(() => {
      document.getElementById("strip")!.scrollLeft = 100;
    });
    await expect
      .poll(async () => (await hello.boundingBox())!.x)
      .toBeLessThan(first.box.x - 90);
    const moved = await middle(hello);
    expect(moved.box.x).toBeLessThan(200);
    expect(moved.box.x + moved.box.width).toBeGreaterThan(200);
    expect(await cardAt(moved.box.x + 2, moved.y)).toBe("");
    expect(await cardAt(moved.box.x + moved.box.width - 2, moved.y)).toContain("DE HELLO");

    // Scrolled all the way, only the second image's card is on show.
    await page.evaluate(() => {
      document.getElementById("strip")!.scrollLeft = 400;
    });
    await expect(sample).toBeVisible();
    await expect(hello).toBeHidden();
    const second = await middle(sample);
    expect(second.box.x).toBeGreaterThanOrEqual(200);
    expect(await cardAt(second.x, second.y)).toContain("DE SAMPLE");
  } finally {
    await context.close();
  }
});

test("leaves images under a reader alone until it closes", async () => {
  const { context, worker } = await launch();

  try {
    const page = await context.newPage();
    const images: Record<string, Buffer> = {
      "first.png": await drawText(page, ["HELLO"]),
      "second.png": await drawText(page, ["SAMPLE"]),
    };
    await context.route(`${IMAGE_URL}*`, (route) =>
      route.fulfill({
        contentType: "image/png",
        body: images[new URL(route.request().url()).pathname.slice(1)],
      }),
    );
    // A reader fills the window over the page, which keeps its own image.
    await context.route(PAGE_URL, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><body style="margin:0; background:#fff">
          <img id="behind" src="${IMAGE_URL}first.png"
            style="position:absolute; left:40px; top:40px; width:400px; height:260px">
          <div id="reader" style="position:fixed; inset:0; background:#f5f5f5">
            <img src="${IMAGE_URL}second.png"
              style="position:absolute; left:500px; top:40px; width:400px; height:260px">
          </div>
        </body>`,
      }),
    );
    await page.goto(PAGE_URL);
    await page.waitForFunction(() =>
      [...document.images].every((image) => image.complete && image.naturalWidth > 0));
    // Let the content script finish starting.
    await page.waitForTimeout(500);
    await worker.evaluate(async (url) => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.tabs.sendMessage(tab!.id!, { type: "START_PAGE_IMAGES" }, { frameId: 0 });
    }, PAGE_URL);

    // Only the reader's image is read and counted.
    const bar = page.locator(".ocr-translate-page-bar");
    await expect(bar).toContainText("Images translated: 1 of 1", { timeout: 60_000 });
    const cards = page.locator(".ocr-translate-overlay-translation-box");
    const hello = cards.filter({ hasText: /DE HELLO/ });
    const sample = cards.filter({ hasText: /DE SAMPLE/ });
    await expect(sample).toBeVisible();
    await expect(hello).toHaveCount(0);

    // Closing the reader uncovers the page image, which is read then.
    await page.evaluate(() => {
      document.getElementById("reader")!.style.display = "none";
    });
    await expect(bar).toContainText("Images translated: 2 of 2", { timeout: 60_000 });
    await expect(hello).toBeVisible();
    await expect(sample).toBeHidden();

    // Opened again, the reader hides the page image's cards.
    await page.evaluate(() => {
      document.getElementById("reader")!.style.display = "";
    });
    await expect(hello).toBeHidden();
    await expect(sample).toBeVisible();
  } finally {
    await context.close();
  }
});

test("keeps translating images on other pages of the site in the same tab", async () => {
  const { context, worker } = await launch();

  try {
    const page = await context.newPage();
    const images: Record<string, Buffer> = {
      "first.png": await drawText(page, ["HELLO"]),
      "second.png": await drawText(page, ["SAMPLE"]),
    };
    await context.route(`${IMAGE_URL}*`, (route) =>
      route.fulfill({
        contentType: "image/png",
        body: images[new URL(route.request().url()).pathname.slice(1)],
      }),
    );
    // Two pages of one site, and a page of another site.
    const html = (image: string) =>
      `<!doctype html><body style="margin:0; background:#fff">
        <img src="${IMAGE_URL}${image}"
          style="position:absolute; left:40px; top:40px; width:400px; height:260px">
      </body>`;
    await context.route("http://site.test/*", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: html(route.request().url().endsWith("/2") ? "second.png" : "first.png"),
      }),
    );
    await context.route("http://other.test/*", (route) =>
      route.fulfill({ contentType: "text/html", body: html("first.png") }),
    );

    // An extension page turns it on, as the popup does.
    const extensionId = new URL(worker.url()).host;
    const controller = await context.newPage();
    await controller.goto(`chrome-extension://${extensionId}/options.html`);
    const setOn = async (enabled: boolean): Promise<void> => {
      const tabId = await worker.evaluate(async () => {
        const [tab] = await chrome.tabs.query({ url: "http://site.test/*" });
        return tab!.id!;
      });
      await controller.evaluate(
        ([id, on]) =>
          chrome.runtime.sendMessage({ type: "SET_PAGE_IMAGES_AUTO", tabId: id, enabled: on }),
        [tabId, enabled] as const,
      );
    };

    const bar = page.locator(".ocr-translate-page-bar");
    const cards = page.locator(".ocr-translate-overlay-translation-box");
    await page.goto("http://site.test/1");
    await page.waitForTimeout(500);

    // The "ON" mark on the toolbar icon of the page's tab.
    const tabId = await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ url: "http://site.test/*" });
      return tab!.id!;
    });
    const mark = () =>
      worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId);
    expect(await mark()).toBe("");
    await setOn(true);
    await expect(cards.filter({ hasText: /DE HELLO/ })).toBeVisible({ timeout: 60_000 });
    await expect.poll(mark).toBe("ON");

    // The browser clears the mark on a hash change; the page still runs. Wait
    // until the browser has it, or the mark is read before it is cleared.
    await page.evaluate(() => (location.hash = "#part"));
    await expect
      .poll(() => worker.evaluate(async (id) => (await chrome.tabs.get(id)).url, tabId))
      .toMatch(/#part$/);
    await expect.poll(mark).toBe("ON");

    // The next page of the site starts by itself.
    await page.goto("http://site.test/2");
    await expect(cards.filter({ hasText: /DE SAMPLE/ })).toBeVisible({ timeout: 60_000 });
    await expect.poll(mark).toBe("ON");

    // A page with no content script has nothing running.
    await page.goto("about:blank");
    await page.waitForTimeout(500);
    expect(await mark()).toBe("");
    await page.goto("http://site.test/2");
    await expect(cards.filter({ hasText: /DE SAMPLE/ })).toBeVisible({ timeout: 60_000 });

    // Another site turns it off, and it stays off back on the first site.
    await page.goto("http://other.test/1");
    await page.waitForTimeout(1500);
    await expect(bar).toHaveCount(0);
    expect(await mark()).toBe("");
    await page.goto("http://site.test/1");
    await page.waitForTimeout(1500);
    await expect(bar).toHaveCount(0);

    // Closing the bar turns it off for the tab.
    await setOn(true);
    await expect(cards.filter({ hasText: /DE HELLO/ })).toBeVisible({ timeout: 60_000 });
    await expect.poll(mark).toBe("ON");
    await bar.getByRole("button", { name: "Stop translation and close overlay" }).click();
    await expect(bar).toHaveCount(0);
    await expect.poll(mark).toBe("");
    await page.reload();
    await page.waitForTimeout(1500);
    await expect(bar).toHaveCount(0);
  } finally {
    await context.close();
  }
});
