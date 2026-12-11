import { describe, expect, it } from "vitest";
import type { OcrBlock, Rect } from "../../shared/types";
import { assembleGroupedResult } from "../../providers/ocr/paddle/assemble";
import {
  buildBubbleRoom,
  buildOverlayLayout,
  fitRectNearBounds,
  getRenderedImageRect,
  groupParagraphs,
  mapAngleToPage,
  mapBboxToPage,
  medianLineThickness,
  moveOverlayLayout,
  paragraphAngle,
  rotatedBounds,
  extendCard,
  separateCards,
} from "./overlay-layout";

function block(
  paragraph: number,
  bbox: Rect,
  text = "x",
): OcrBlock {
  return { text, bbox, paragraph };
}

function degrees(radians: number): number {
  return (radians * 180) / Math.PI;
}

function radians(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

/** A block whose text sits at `tilt` degrees, with `bbox` grown to hold it the
 * way the detector's axis-aligned box would be. */
function tiltedBlock(
  paragraph: number,
  rect: Rect,
  tilt: number,
  text = "x",
): OcrBlock {
  const angle = radians(tilt);
  return {
    text,
    bbox: rotatedBounds(rect, angle),
    oriented: { rect, angle },
    paragraph,
  };
}

describe("getRenderedImageRect", () => {
  it("excludes side gutters from a contained lightbox image", () => {
    expect(
      getRenderedImageRect({
        elementRect: { x: 0, y: 0, width: 2400, height: 1200 },
        naturalWidth: 1600,
        naturalHeight: 1200,
        objectFit: "contain",
        objectPosition: "50% 50%",
      }),
    ).toEqual({ x: 400, y: 0, width: 1600, height: 1200 });
  });

  it("draws a covering image past the element, by its position", () => {
    expect(
      getRenderedImageRect({
        elementRect: { x: 10, y: 20, width: 400, height: 200 },
        naturalWidth: 600,
        naturalHeight: 600,
        objectFit: "cover",
        objectPosition: "50% 50%",
      }),
    ).toEqual({ x: 10, y: -80, width: 400, height: 400 });
    expect(
      getRenderedImageRect({
        elementRect: { x: 10, y: 20, width: 400, height: 200 },
        naturalWidth: 600,
        naturalHeight: 600,
        objectFit: "cover",
        objectPosition: "50% 0%",
      }),
    ).toEqual({ x: 10, y: 20, width: 400, height: 400 });
  });

  it("draws an image at its own size without fitting", () => {
    expect(
      getRenderedImageRect({
        elementRect: { x: 0, y: 0, width: 200, height: 100 },
        naturalWidth: 300,
        naturalHeight: 60,
        objectFit: "none",
        objectPosition: "left top",
      }),
    ).toEqual({ x: 0, y: 0, width: 300, height: 60 });
  });

  it("stretches a filled image to the element", () => {
    expect(
      getRenderedImageRect({
        elementRect: { x: 5, y: 5, width: 200, height: 100 },
        naturalWidth: 300,
        naturalHeight: 300,
        objectFit: "fill",
        objectPosition: "50% 50%",
      }),
    ).toEqual({ x: 5, y: 5, width: 200, height: 100 });
  });

  it("keeps the element rect when its aspect ratio matches the image", () => {
    expect(
      getRenderedImageRect({
        elementRect: { x: 24, y: 16, width: 1200, height: 900 },
        naturalWidth: 1600,
        naturalHeight: 1200,
        objectFit: "contain",
        objectPosition: "50% 50%",
      }),
    ).toEqual({ x: 24, y: 16, width: 1200, height: 900 });
  });
});

describe("groupParagraphs", () => {
  it("unions block bboxes that share a paragraph index", () => {
    const groups = groupParagraphs([
      block(0, { x: 0, y: 0, width: 10, height: 4 }, "a"),
      block(0, { x: 12, y: 1, width: 8, height: 5 }, "b"),
      block(1, { x: 0, y: 20, width: 30, height: 6 }, "c"),
    ]);

    expect(groups).toMatchObject([
      { paragraph: 0, bbox: { x: 0, y: 0, width: 20, height: 6 }, texts: ["a", "b"] },
      { paragraph: 1, bbox: { x: 0, y: 20, width: 30, height: 6 }, texts: ["c"] },
    ]);
  });

  it("keeps each block's own bbox alongside the union", () => {
    const groups = groupParagraphs([
      block(0, { x: 0, y: 0, width: 10, height: 4 }, "a"),
      block(0, { x: 12, y: 1, width: 8, height: 5 }, "b"),
    ]);

    expect(groups[0]?.lineBboxes).toEqual([
      { x: 0, y: 0, width: 10, height: 4 },
      { x: 12, y: 1, width: 8, height: 5 },
    ]);
  });

  it("orders groups by paragraph index", () => {
    const groups = groupParagraphs([
      block(2, { x: 0, y: 40, width: 5, height: 5 }),
      block(0, { x: 0, y: 0, width: 5, height: 5 }),
      block(1, { x: 0, y: 20, width: 5, height: 5 }),
    ]);
    expect(groups.map((g) => g.paragraph)).toEqual([0, 1, 2]);
  });

  it("keeps blocks without a paragraph index as separate paragraphs", () => {
    const groups = groupParagraphs([
      { text: "a", bbox: { x: 0, y: 0, width: 5, height: 5 } },
      { text: "b", bbox: { x: 0, y: 10, width: 5, height: 5 } },
    ]);
    expect(groups).toHaveLength(2);
  });
});

describe("mapBboxToPage", () => {
  it("maps a crop-pixel bbox onto the selection rect by fraction", () => {
    // Crop is 200x100 px; selection is 100x50 CSS px at (1000, 500) — i.e. a
    // 2x device-pixel ratio. A bbox at the crop's centre maps to the rect's.
    const rect: Rect = { x: 1000, y: 500, width: 100, height: 50 };
    const mapped = mapBboxToPage(
      { x: 100, y: 50, width: 40, height: 20 },
      200,
      100,
      rect,
    );
    expect(mapped).toEqual({ x: 1050, y: 525, width: 20, height: 10 });
  });
});

describe("buildOverlayLayout", () => {
  const base = {
    blocks: [
      block(0, { x: 0, y: 0, width: 100, height: 10 }),
      block(1, { x: 0, y: 50, width: 100, height: 10 }),
    ],
    imageWidth: 100,
    imageHeight: 100,
    rect: { x: 0, y: 0, width: 100, height: 100 } as Rect,
  };

  it("assigns a translated line per paragraph when line counts match", () => {
    const layout = buildOverlayLayout({
      ...base,
      ocrText: "hello\nworld",
      translationText: "bonjour\nmonde",
    });
    expect(layout.segmented).toBe(true);
    expect(layout.paragraphs.map((p) => p.original)).toEqual([
      "hello",
      "world",
    ]);
    expect(layout.paragraphs.map((p) => p.translated)).toEqual([
      "bonjour",
      "monde",
    ]);
    expect(layout.paragraphs[0].sourceRect).toEqual({
      x: 0,
      y: 0,
      width: 100,
      height: 10,
    });
  });

  it("maps each detected line onto the page for the text layer", () => {
    const layout = buildOverlayLayout({
      ocrText: "hello world",
      translationText: "bonjour monde",
      // Two lines in one paragraph, crop pixels at 2x the page rect.
      blocks: [
        block(0, { x: 0, y: 0, width: 100, height: 10 }, "hello"),
        block(0, { x: 0, y: 20, width: 60, height: 10 }, "world"),
      ],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 10, y: 20, width: 50, height: 50 },
    });

    // Blocks without a detected tilt fall back to their own bbox, untilted.
    expect(layout.paragraphs[0].lines).toEqual([
      {
        rect: { x: 10, y: 20, width: 50, height: 5 },
        oriented: { rect: { x: 10, y: 20, width: 50, height: 5 }, angle: 0 },
        text: "hello",
        vertical: false,
      },
      {
        rect: { x: 10, y: 30, width: 30, height: 5 },
        oriented: { rect: { x: 10, y: 30, width: 30, height: 5 }, angle: 0 },
        text: "world",
        vertical: false,
      },
    ]);
  });

  describe("with corrected text", () => {
    const char = (text: string, x: number) => ({
      text,
      bbox: { x, y: 0, width: 10, height: 10 },
    });
    const blocks: OcrBlock[] = [
      {
        ...block(0, { x: 0, y: 0, width: 30, height: 10 }, "ofd"),
        chars: [char("o", 0), char("f", 10), char("d", 20)],
      },
      block(0, { x: 0, y: 20, width: 50, height: 10 }, "name"),
      block(1, { x: 0, y: 50, width: 50, height: 10 }, "other"),
    ];
    const build = (ocrText: string) =>
      buildOverlayLayout({
        ...base,
        blocks,
        ocrText,
        translationText: ocrText,
      });

    it("knows which line of the text each paragraph is", () => {
      expect(build("ofd name\nother").paragraphs.map((p) => p.line)).toEqual([0, 1]);
    });

    it("puts the correction on its line, keeping the character boxes", () => {
      const [first, second] = build("old name\nother").paragraphs;
      expect(first.original).toBe("old name");
      expect(first.lines.map((line) => line.text)).toEqual(["old", "name"]);
      expect(first.lines[0].chars).toEqual([
        { text: "o", rect: { x: 0, y: 0, width: 10, height: 10 } },
        { text: "l", rect: { x: 10, y: 0, width: 10, height: 10 } },
        { text: "d", rect: { x: 20, y: 0, width: 10, height: 10 } },
      ]);
      expect(second.lines.map((line) => line.text)).toEqual(["other"]);
    });

    it("keeps the recognized lines when text lines no longer match paragraphs", () => {
      const paragraphs = build("old\nname\nother").paragraphs;
      expect(paragraphs[0].lines.map((line) => line.text)).toEqual(["ofd", "name"]);
      expect(paragraphs[1].lines.map((line) => line.text)).toEqual(["other"]);
    });
  });

  it("marks lines of a vertical paragraph, so mixed captures keep both", () => {
    const layout = buildOverlayLayout({
      ocrText: "\u7e26\u66f8\u304d\nhorizontal caption",
      translationText: "vertical\ncaption",
      blocks: [
        { text: "縦書き", bbox: { x: 0, y: 0, width: 10, height: 60 }, paragraph: 0, orientation: "vertical" },
        { text: "horizontal caption", bbox: { x: 0, y: 80, width: 90, height: 10 }, paragraph: 1, orientation: "horizontal" },
      ],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 0, y: 0, width: 100, height: 100 },
    });

    expect(layout.paragraphs.map((p) => p.lines[0].vertical)).toEqual([
      true,
      false,
    ]);
  });

  it("falls back to the combined translation when line counts differ", () => {
    const layout = buildOverlayLayout({
      ...base,
      ocrText: "hello\nworld",
      translationText: "bonjour le monde",
    });
    expect(layout.segmented).toBe(false);
    expect(layout.paragraphs.every((p) => p.translated === null)).toBe(true);
    expect(layout.combinedTranslation).toBe("bonjour le monde");
    // Combined rect spans both paragraph rects.
    expect(layout.combinedRect).toEqual({ x: 0, y: 0, width: 100, height: 60 });
  });

  it("falls back when edited OCR text has fewer lines than OCR paragraph groups", () => {
    const layout = buildOverlayLayout({
      ...base,
      ocrText: "hello world",
      translationText: "bonjour le monde",
    });

    expect(layout.segmented).toBe(false);
    expect(layout.paragraphs.every((p) => p.translated === null)).toBe(true);
    expect(layout.combinedTranslation).toBe("bonjour le monde");
  });

  it("widens and centers painted boxes for vertical source text", () => {
    const layout = buildOverlayLayout({
      blocks: [
        {
          ...block(0, { x: 40, y: 0, width: 20, height: 100 }),
          orientation: "vertical",
        },
      ],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 0, y: 0, width: 80, height: 100 },
      ocrText: "縦書きのサンプル文",
      translationText: "Generic translated phrase",
    });

    expect(layout.paragraphs[0].sourceRect.width).toBeCloseTo(100);
    expect(layout.paragraphs[0].sourceRect.height).toBeCloseTo(16);
    expect(layout.paragraphs[0].translationRect.width).toBe(110);
    expect(layout.paragraphs[0].translationRect.height).toBeCloseTo(16);
    expect(layout.combinedRect).toEqual({
      x: -15,
      y: 0,
      width: 110,
      height: 100,
    });
  });

  // The original view's frame and popover stay on the text they came from, even
  // where the painted box was widened away from it.
  it("keeps the combined source rect on the vertical source text", () => {
    const layout = buildOverlayLayout({
      blocks: [
        {
          ...block(0, { x: 40, y: 0, width: 20, height: 100 }),
          orientation: "vertical",
        },
      ],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 0, y: 0, width: 80, height: 100 },
      ocrText: "縦書きのサンプル文",
      translationText: "Generic translated phrase",
    });

    expect(layout.combinedSourceRect.x).toBeCloseTo(32);
    expect(layout.combinedSourceRect.y).toBeCloseTo(0);
    expect(layout.combinedSourceRect.width).toBeCloseTo(16);
    expect(layout.combinedSourceRect.height).toBeCloseTo(100);
  });

  it("widens vertical CJK translations", () => {
    const layout = buildOverlayLayout({
      blocks: [
        {
          ...block(0, { x: 50, y: 0, width: 20, height: 100 }),
          orientation: "vertical",
        },
      ],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 0, y: 0, width: 100, height: 100 },
      ocrText: "縦書きのサンプル文",
      translationText: "翻訳の例文です",
    });

    expect(layout.paragraphs[0].translationRect.width).toBe(110);
  });

  it("marks paragraphs vertical so the original view can match the layout", () => {
    const layout = buildOverlayLayout({
      ...base,
      ocrText: "hello\nworld",
      translationText: "bonjour\nmonde",
      orientation: "vertical",
    });
    expect(layout.paragraphs.map((p) => p.vertical)).toEqual([true, true]);
  });

  it("keeps vertical originals joined within a paragraph", () => {
    const layout = buildOverlayLayout({
      blocks: [
        block(0, { x: 60, y: 0, width: 20, height: 60 }, "最初"),
        block(0, { x: 30, y: 0, width: 20, height: 100 }, "中央の列"),
        block(0, { x: 0, y: 0, width: 20, height: 60 }, "最後"),
      ],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 0, y: 0, width: 100, height: 100 },
      ocrText: "最初中央の列最後",
      translationText: "Generic translated phrase",
      orientation: "vertical",
    });

    expect(layout.paragraphs[0].original).toBe("最初中央の列最後");
    expect(layout.combinedTranslation).toBe("Generic translated phrase");
  });

  it("treats missing orientation as horizontal", () => {
    const layout = buildOverlayLayout({
      ...base,
      ocrText: "hello\nworld",
      translationText: "bonjour\nmonde",
    });
    expect(layout.paragraphs.map((p) => p.vertical)).toEqual([false, false]);
  });

  it("lets a horizontal block override the vertical layout", () => {
    const layout = buildOverlayLayout({
      blocks: [
        { text: "縦の", bbox: { x: 60, y: 0, width: 20, height: 60 }, paragraph: 0, orientation: "vertical" },
        { text: "文章", bbox: { x: 30, y: 0, width: 20, height: 80 }, paragraph: 0, orientation: "vertical" },
        { text: "Footer", bbox: { x: 0, y: 90, width: 50, height: 8 }, paragraph: 1, orientation: "horizontal" },
      ],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 0, y: 0, width: 100, height: 100 },
      ocrText: "縦の文章\nFooter",
      translationText: "Translated phrase\nFooter",
      orientation: "vertical",
    });

    expect(layout.paragraphs.map((p) => p.vertical)).toEqual([true, false]);
    expect(layout.paragraphs[0].original).toBe("縦の文章");
    expect(layout.paragraphs[1].original).toBe("Footer");
  });
});

describe("rotatedBounds", () => {
  it("returns the rect itself when there is no tilt", () => {
    const rect = { x: 5, y: 6, width: 40, height: 10 };
    expect(rotatedBounds(rect, 0)).toEqual(rect);
  });

  it("grows around a tilt, keeping the centre", () => {
    const bounds = rotatedBounds(
      { x: 0, y: 0, width: 100, height: 20 },
      radians(30),
    );
    expect(bounds.width).toBeCloseTo(100 * Math.cos(radians(30)) + 20 * 0.5, 4);
    expect(bounds.height).toBeCloseTo(100 * 0.5 + 20 * Math.cos(radians(30)), 4);
    expect(bounds.x + bounds.width / 2).toBeCloseTo(50, 6);
    expect(bounds.y + bounds.height / 2).toBeCloseTo(10, 6);
  });
});

describe("mapAngleToPage", () => {
  it("keeps the tilt when both axes scale alike", () => {
    expect(mapAngleToPage(radians(20), 0.5, 0.5)).toBeCloseTo(radians(20), 9);
  });

  it("shears the tilt when the axes scale apart", () => {
    // Squashing the vertical axis flattens the line it runs along.
    expect(degrees(mapAngleToPage(radians(45), 1, 0.5))).toBeCloseTo(
      degrees(Math.atan(0.5)),
      6,
    );
  });
});

describe("paragraphAngle", () => {
  it("reports no tilt for upright lines", () => {
    expect(
      paragraphAngle([
        { rect: { x: 0, y: 0, width: 100, height: 10 }, angle: 0 },
      ]),
    ).toBe(0);
  });

  it("snaps away the degree or two a detector box wanders", () => {
    expect(
      paragraphAngle([
        { rect: { x: 0, y: 0, width: 100, height: 10 }, angle: radians(1.2) },
      ]),
    ).toBe(0);
  });

  it("weights each line by its length", () => {
    const angle = paragraphAngle([
      { rect: { x: 0, y: 0, width: 300, height: 10 }, angle: radians(10) },
      { rect: { x: 0, y: 0, width: 100, height: 10 }, angle: radians(14) },
    ]);
    // The length-weighted mean: (10 * 300 + 14 * 100) / 400.
    expect(degrees(angle)).toBeCloseTo(11, 2);
  });

  it("lets near-square lines abstain, having no direction to report", () => {
    const angle = paragraphAngle([
      { rect: { x: 0, y: 0, width: 200, height: 20 }, angle: radians(12) },
      { rect: { x: 0, y: 0, width: 22, height: 20 }, angle: radians(-40) },
    ]);
    expect(degrees(angle)).toBeCloseTo(12, 6);
  });

  it("reports none when every line abstains", () => {
    expect(
      paragraphAngle([
        { rect: { x: 0, y: 0, width: 20, height: 18 }, angle: radians(30) },
      ]),
    ).toBe(0);
  });
});

describe("buildOverlayLayout tilted text", () => {
  it.each([-25, 25, 155])("keeps a horizontal inset at %s° on a vertical page", (tilt) => {
    const inset = tiltedBlock(0, { x: 100, y: 200, width: 150, height: 50 }, tilt, "sample");
    const ocr = assembleGroupedResult([
      [{ ...inset, confidence: 1 }],
      [{ text: "column", bbox: { x: 400, y: 0, width: 40, height: 600 }, confidence: 1 }],
    ]);
    expect(ocr.orientation).toBe("vertical");
    const layout = buildOverlayLayout({
      ocrText: ocr.text,
      translationText: ocr.text,
      blocks: ocr.blocks ?? [],
      orientation: ocr.orientation,
      imageWidth: 600,
      imageHeight: 800,
      rect: { x: 0, y: 0, width: 600, height: 800 },
    });
    const paragraph = layout.paragraphs.find((paragraph) => paragraph.original === "sample")!;
    expect(paragraph.vertical).toBe(false);
    expect(degrees(paragraph.angle)).toBeCloseTo(tilt === 155 ? -25 : tilt, 6);
  });

  it("wraps a tilted line in a box that follows it", () => {
    const layout = buildOverlayLayout({
      ocrText: "hello",
      translationText: "bonjour",
      blocks: [
        tiltedBlock(0, { x: 20, y: 40, width: 200, height: 20 }, 15, "hello"),
      ],
      imageWidth: 400,
      imageHeight: 200,
      rect: { x: 0, y: 0, width: 400, height: 200 },
    });

    const paragraph = layout.paragraphs[0];
    expect(degrees(paragraph.angle)).toBeCloseTo(15, 6);
    // The snug box, not the wider one the axis-aligned bbox had to grow to.
    expect(paragraph.sourceRect.width).toBeCloseTo(200, 6);
    expect(paragraph.sourceRect.height).toBeCloseTo(20, 6);
    expect(paragraph.sourceRect.x).toBeCloseTo(20, 6);
    expect(paragraph.sourceRect.y).toBeCloseTo(40, 6);
  });

  it("leaves upright paragraphs on the union of their bboxes", () => {
    const layout = buildOverlayLayout({
      ocrText: "hello\nworld",
      translationText: "bonjour\nmonde",
      blocks: [
        block(0, { x: 0, y: 0, width: 100, height: 10 }, "hello"),
        block(1, { x: 0, y: 50, width: 100, height: 10 }, "world"),
      ],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 0, y: 0, width: 100, height: 100 },
    });

    expect(layout.paragraphs.map((p) => p.angle)).toEqual([0, 0]);
    expect(layout.paragraphs[0].sourceRect).toEqual({
      x: 0,
      y: 0,
      width: 100,
      height: 10,
    });
  });

  it("boxes a tilted paragraph's lines together in their own frame", () => {
    // Two lines stacked along the same 20-degree tilt.
    const tilt = radians(20);
    const step = { x: -10 * Math.sin(tilt), y: 10 * Math.cos(tilt) };
    const layout = buildOverlayLayout({
      ocrText: "hello world",
      translationText: "bonjour monde",
      blocks: [
        tiltedBlock(0, { x: 100, y: 100, width: 120, height: 10 }, 20, "hello"),
        tiltedBlock(
          0,
          { x: 100 + step.x, y: 100 + step.y, width: 120, height: 10 },
          20,
          "world",
        ),
      ],
      imageWidth: 400,
      imageHeight: 400,
      rect: { x: 0, y: 0, width: 400, height: 400 },
    });

    const paragraph = layout.paragraphs[0];
    expect(degrees(paragraph.angle)).toBeCloseTo(20, 6);
    expect(paragraph.sourceRect.width).toBeCloseTo(120, 6);
    expect(paragraph.sourceRect.height).toBeCloseTo(20, 6);
  });

  it("maps a tilted line's character boxes onto the page", () => {
    const angle = radians(15);
    const layout = buildOverlayLayout({
      ocrText: "ab",
      translationText: "xy",
      blocks: [
        {
          ...tiltedBlock(0, { x: 20, y: 40, width: 200, height: 20 }, 15, "ab"),
          chars: [
            {
              text: "a",
              bbox: rotatedBounds({ x: 20, y: 40, width: 100, height: 20 }, angle),
              oriented: { rect: { x: 20, y: 40, width: 100, height: 20 }, angle },
            },
            {
              text: "b",
              bbox: rotatedBounds({ x: 120, y: 40, width: 100, height: 20 }, angle),
              oriented: { rect: { x: 120, y: 40, width: 100, height: 20 }, angle },
            },
          ],
        },
      ],
      imageWidth: 400,
      imageHeight: 200,
      rect: { x: 0, y: 0, width: 400, height: 200 },
    });

    const chars = layout.paragraphs[0].lines[0].chars!;
    expect(chars.map((char) => char.text)).toEqual(["a", "b"]);
    // The tilted box rides along beside the axis-aligned one, which the tilt
    // has grown; the text layer places spans from the tilted one.
    expect(chars[0].oriented!.rect.width).toBeCloseTo(100, 6);
    expect(degrees(chars[0].oriented!.angle)).toBeCloseTo(15, 6);
    expect(chars[0].rect.width).toBeGreaterThan(chars[0].oriented!.rect.width);
  });

  it("keeps the combined box upright around paragraphs tilted each way", () => {
    const layout = buildOverlayLayout({
      ocrText: "hello\nworld",
      // One line for two paragraphs, so the combined box is what gets used.
      translationText: "bonjour monde",
      blocks: [
        tiltedBlock(0, { x: 50, y: 20, width: 200, height: 20 }, 15, "hello"),
        tiltedBlock(1, { x: 50, y: 120, width: 200, height: 20 }, -15, "world"),
      ],
      imageWidth: 400,
      imageHeight: 200,
      rect: { x: 0, y: 0, width: 400, height: 200 },
    });

    expect(layout.segmented).toBe(false);
    const tiltedWidth =
      200 * Math.cos(radians(15)) + 20 * Math.sin(radians(15));
    expect(layout.combinedSourceRect.width).toBeCloseTo(tiltedWidth, 6);
    expect(layout.combinedSourceRect.x).toBeCloseTo(
      150 - tiltedWidth / 2,
      6,
    );
  });
});

describe("moveOverlayLayout", () => {
  const layout = buildOverlayLayout({
    ocrText: "hello\nworld",
    translationText: "one line for both",
    blocks: [
      {
        text: "hello",
        bbox: { x: 0, y: 0, width: 100, height: 10 },
        paragraph: 0,
        chars: [{ text: "h", bbox: { x: 0, y: 0, width: 20, height: 10 } }],
      },
      block(1, { x: 0, y: 50, width: 100, height: 10 }, "world"),
    ],
    imageWidth: 100,
    imageHeight: 100,
    rect: { x: 0, y: 0, width: 100, height: 100 },
  });

  it("shifts every rectangle a rebuild reads, not just the boxes on screen", () => {
    const moved = moveOverlayLayout(layout, 10, -5);
    const shifted = (before: Rect, after: Rect): boolean =>
      after.x === before.x + 10 &&
      after.y === before.y - 5 &&
      after.width === before.width &&
      after.height === before.height;

    expect(shifted(layout.combinedRect, moved.combinedRect)).toBe(true);
    expect(shifted(layout.combinedSourceRect, moved.combinedSourceRect)).toBe(
      true,
    );
    moved.paragraphs.forEach((paragraph, index) => {
      const before = layout.paragraphs[index];
      expect(shifted(before.sourceRect, paragraph.sourceRect)).toBe(true);
      expect(shifted(before.translationRect, paragraph.translationRect)).toBe(
        true,
      );
      paragraph.lines.forEach((line, lineIndex) => {
        expect(shifted(before.lines[lineIndex].rect, line.rect)).toBe(true);
        expect(
          shifted(
            before.lines[lineIndex].oriented!.rect,
            line.oriented!.rect,
          ),
        ).toBe(true);
      });
    });
    expect(moved.paragraphs[0].lines[0].chars?.[0].rect).toEqual({
      x: 10,
      y: -5,
      width: 20,
      height: 10,
    });
  });

  it("leaves the layout alone when nothing moved", () => {
    expect(moveOverlayLayout(layout, 0, 0)).toBe(layout);
  });
});

describe("medianLineThickness", () => {
  it("takes the short side of each line, whichever way it runs", () => {
    expect(
      medianLineThickness([
        { rect: { x: 0, y: 0, width: 100, height: 10 }, angle: 0 },
        { rect: { x: 0, y: 0, width: 14, height: 80 }, angle: 0 },
        { rect: { x: 0, y: 0, width: 60, height: 12 }, angle: 0 },
      ]),
    ).toBe(12);
  });

  it("is zero without lines", () => {
    expect(medianLineThickness([])).toBe(0);
  });

  it("sets each paragraph's text size from its lines", () => {
    const layout = buildOverlayLayout({
      blocks: [
        { ...block(0, { x: 10, y: 0, width: 20, height: 100 }), orientation: "vertical" },
        { ...block(1, { x: 60, y: 0, width: 10, height: 100 }), orientation: "vertical" },
      ],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 0, y: 0, width: 100, height: 100 },
      ocrText: "a\nb",
      translationText: "one\ntwo",
    });
    expect(layout.paragraphs.map((p) => p.textSize)).toEqual([20, 10]);
    expect(layout.combinedTextSize).toBe(15);
  });
});

describe("separateCards", () => {
  const column = (x: number): Rect => ({ x, y: 0, width: 20, height: 200 });

  it("slides cards in neighbouring columns apart along the columns", () => {
    const [a, b] = separateCards([
      { rect: { x: 0, y: 80, width: 60, height: 40 }, slide: column(10) },
      { rect: { x: 30, y: 90, width: 60, height: 40 }, slide: column(50) },
    ]);
    // Moving along y frees them with less travel than along x would need.
    expect(a.x).toBe(0);
    expect(b.x).toBe(30);
    expect(a.y + a.height).toBeLessThanOrEqual(b.y);
  });

  it("leaves cards that do not overlap alone", () => {
    const cards = [
      { rect: { x: 0, y: 0, width: 20, height: 20 }, slide: column(0) },
      { rect: { x: 30, y: 0, width: 20, height: 20 }, slide: column(30) },
    ];
    expect(separateCards(cards)).toEqual(cards.map((card) => card.rect));
  });

  it("moves only the card that has room", () => {
    const fixed = { x: 50, y: 50, width: 0, height: 0 };
    const [a, b] = separateCards([
      { rect: { x: 30, y: 30, width: 40, height: 40 }, slide: fixed },
      { rect: { x: 40, y: 50, width: 40, height: 40 }, slide: column(50) },
    ]);
    expect(a).toEqual({ x: 30, y: 30, width: 40, height: 40 });
    expect(b.y).toBeGreaterThanOrEqual(70);
  });

  it("keeps cards inside the bounds", () => {
    const bounds = { x: 0, y: 0, width: 100, height: 60 };
    const placed = separateCards(
      [
        { rect: { x: 0, y: 10, width: 60, height: 30 }, slide: column(20) },
        { rect: { x: 30, y: 20, width: 60, height: 30 }, slide: column(50) },
      ],
      bounds,
    );
    for (const rect of placed) {
      expect(rect.y).toBeGreaterThanOrEqual(0);
      expect(rect.y + rect.height).toBeLessThanOrEqual(60);
    }
    expect(placed[0].y + placed[0].height).toBeLessThanOrEqual(placed[1].y);
  });
});

describe("extendCard", () => {
  const card = { x: 140, y: 115, width: 120, height: 30 };
  const cover = { x: 100, y: 100, width: 200, height: 60 };

  it("extends a card over its cover", () => {
    expect(extendCard([card], 0, cover)).toEqual(cover);
  });

  it("keeps the parts of a card outside its cover", () => {
    expect(extendCard([{ ...card, x: 80, width: 240 }], 0, cover)).toEqual({
      x: 80,
      y: 100,
      width: 240,
      height: 60,
    });
  });

  it("stops at the edge of another card", () => {
    const other = { x: 270, y: 110, width: 100, height: 40 };
    expect(extendCard([card, other], 0, cover)).toEqual({
      x: 100,
      y: 100,
      width: 171,
      height: 60,
    });
  });

  it("pulls back the side that loses the least", () => {
    const other = { x: 280, y: 150, width: 50, height: 50 };
    expect(extendCard([card, other], 0, cover)).toEqual({
      x: 100,
      y: 100,
      width: 181,
      height: 60,
    });
  });

  it("ignores a card it touches by less than a pixel", () => {
    const other = { x: 100, y: 144.5, width: 150, height: 30 };
    expect(extendCard([card, other], 0, cover)).toEqual({
      x: 100,
      y: 100,
      width: 200,
      height: 45.5,
    });
  });

  it("does not extend a card that already overlaps another one", () => {
    const other = { x: 200, y: 120, width: 100, height: 20 };
    expect(extendCard([card, other], 0, cover)).toBeUndefined();
  });
});

describe("bubble room", () => {
  it("uses the middle of the bubble, grown to cover the source text", () => {
    const room = buildBubbleRoom(
      { x: 0, y: 0, width: 100, height: 200 },
      { x: 50, y: 40, width: 40, height: 100 },
      { x: 0, y: 0, width: 500, height: 500 },
    );
    expect(room).toEqual({ x: 10, y: 20, width: 80, height: 160 });
  });

  it("is cut to the capture", () => {
    const room = buildBubbleRoom(
      { x: -50, y: 0, width: 100, height: 100 },
      { x: 0, y: 20, width: 20, height: 60 },
      { x: 0, y: 0, width: 500, height: 500 },
    );
    expect(room).toEqual({ x: 0, y: 10, width: 40, height: 80 });
  });

  it("is none when the bubble is no wider than the source text", () => {
    expect(
      buildBubbleRoom(
        { x: 0, y: 0, width: 40, height: 100 },
        { x: 0, y: 10, width: 40, height: 80 },
        { x: 0, y: 0, width: 500, height: 500 },
      ),
    ).toBeUndefined();
  });

  it("offers a bubble's room to its translation", () => {
    const layout = buildOverlayLayout({
      blocks: [
        {
          ...block(0, { x: 40, y: 20, width: 20, height: 60 }),
          orientation: "vertical",
          oriented: { rect: { x: 20, y: 40, width: 60, height: 20 }, angle: Math.PI / 2 },
          bubble: { x: 0, y: 0, width: 100, height: 100 },
        },
      ],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 0, y: 0, width: 200, height: 200 },
      ocrText: "縦書き",
      translationText: "Generic phrase",
    });
    const [paragraph] = layout.paragraphs;
    expect(paragraph.angle).toBe(0);
    expect(paragraph.bubbleRoom).toEqual({ x: 20, y: 20, width: 160, height: 160 });
    // The card may still spill past a bubble its text does not fit.
    expect(paragraph.translationRect).toEqual({ x: 20, y: 20, width: 160, height: 160 });
  });

  it("keeps the plain room without a bubble", () => {
    const layout = buildOverlayLayout({
      blocks: [block(0, { x: 40, y: 20, width: 20, height: 10 })],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 0, y: 0, width: 100, height: 100 },
      ocrText: "a",
      translationText: "b",
    });
    expect(layout.paragraphs[0]).not.toHaveProperty("bubbleRoom");
    expect(layout.paragraphs[0].translationRect).toEqual(layout.paragraphs[0].sourceRect);
  });
});

describe("bubble room with a narrow bubble", () => {
  it("keeps the plain room as the limit when it is wider", () => {
    const layout = buildOverlayLayout({
      blocks: [
        {
          ...block(0, { x: 45, y: 20, width: 10, height: 60 }),
          orientation: "vertical",
          oriented: { rect: { x: 20, y: 45, width: 60, height: 10 }, angle: Math.PI / 2 },
          bubble: { x: 35, y: 10, width: 30, height: 80 },
        },
      ],
      imageWidth: 100,
      imageHeight: 100,
      rect: { x: 0, y: 0, width: 400, height: 400 },
      ocrText: "縦書き",
      translationText: "Generic phrase",
    });
    const [paragraph] = layout.paragraphs;
    expect(paragraph.bubbleRoom?.width).toBeCloseTo(96);
    expect(paragraph.translationRect.width).toBe(110);
    expect(paragraph.translationRect.height).toBeCloseTo(256);
  });
});

describe("fitRectNearBounds", () => {
  const bounds = { x: 0, y: 0, width: 100, height: 100 };

  it("shifts a rect that spills over an edge back inside", () => {
    expect(fitRectNearBounds({ x: 80, y: -10, width: 40, height: 30 }, bounds)).toEqual({
      x: 60,
      y: 0,
      width: 40,
      height: 30,
    });
  });

  it("leaves an axis alone where the rect is too big to fit", () => {
    expect(fitRectNearBounds({ x: -20, y: 90, width: 140, height: 30 }, bounds)).toEqual({
      x: -20,
      y: 70,
      width: 140,
      height: 30,
    });
  });
});
