import type { Rect } from "@/shared/types";
import { sampleCanvas } from "./canvas-sample";
import { renderedImageRect, type ImageElement } from "./image-rect";

// Elements that paint content over whatever is under them.
const REPLACED_ELEMENTS = new Set([
  "embed",
  "iframe",
  "img",
  "object",
  "svg",
  "video",
]);

// Smaller images are icons and the like. A press on one starts an area.
const MIN_IMAGE_SIZE = 30;
const CANVAS_SAMPLE_AGE_MS = 150;

// The topmost image a user can see at a viewport point, or the iframe showing
// a page there; its own content script looks inside it. Hit testing already
// skips clipped, hidden, and inert images; this also skips images behind a
// backdrop or panel, such as the page under a lightbox. Images with
// pointer-events: none are skipped too: bounds alone can't tell whether they
// are visible. A point in an image's object-fit bars is on no image.
export function findImageAtPoint(
  x: number,
  y: number,
  ignore?: Element,
): ImageElement | HTMLIFrameElement | undefined {
  const stack = elementsAtPoint(document, x, y, ignore);

  for (const [index, element] of stack.entries()) {
    if (
      (element instanceof HTMLIFrameElement || isSelectableImage(element)) &&
      !isCovered(element, stack.slice(0, index))
    ) {
      return element instanceof HTMLIFrameElement || showsPictureAt(element, x, y)
        ? element
        : undefined;
    }
  }
  return undefined;
}

// Whether the picture itself, not an empty bar beside it, is at the point.
function showsPictureAt(image: ImageElement, x: number, y: number): boolean {
  const rect = renderedImageRect(image);
  return (
    !rect ||
    (x >= rect.x - 1 &&
      x <= rect.x + rect.width + 1 &&
      y >= rect.y - 1 &&
      y <= rect.y + rect.height + 1)
  );
}

// Points this far in from the edges of an image are tested for cover.
const COVER_INSET = 8;

// Whether the page paints over all of `visible`, the part of an image's
// picture on show, such as a reader or lightbox opened over it. A few points
// are tested, so a sticky header over part of it does not count. Undefined
// when none of it is in the viewport, where hit testing can't tell.
export function isImageCovered(
  image: ImageElement,
  visible: Rect,
  ignore?: Element,
): boolean | undefined {
  const left = Math.max(visible.x, 0);
  const top = Math.max(visible.y, 0);
  const right = Math.min(visible.x + visible.width, window.innerWidth);
  const bottom = Math.min(visible.y + visible.height, window.innerHeight);
  if (right - left < 1 || bottom - top < 1) {
    return undefined;
  }
  const insetX = Math.min(COVER_INSET, (right - left) / 4);
  const insetY = Math.min(COVER_INSET, (bottom - top) / 4);
  const points = [
    [(left + right) / 2, (top + bottom) / 2],
    [left + insetX, top + insetY],
    [right - insetX, top + insetY],
    [left + insetX, bottom - insetY],
    [right - insetX, bottom - insetY],
  ];
  return points.every(([x, y]) => {
    const stack = elementsAtPoint(document, x!, y!, ignore);
    const index = stack.indexOf(image);
    // Not hit at all, such as with pointer-events: none: nothing to go by.
    return index >= 0 && isCovered(image, stack.slice(0, index));
  });
}

// Hit testing reports a shadow tree as its host. Open shadow trees are
// expanded in place, each element listed just above its host.
export function elementsAtPoint(
  root: Document | ShadowRoot,
  x: number,
  y: number,
  ignore: Element | undefined,
): Element[] {
  return root.elementsFromPoint(x, y).flatMap((element) => {
    // A shadow root also reports the elements around it; the caller has them.
    if (element === ignore || element.getRootNode() !== root) {
      return [];
    }
    const shadow = element.shadowRoot;
    return shadow
      ? [...elementsAtPoint(shadow, x, y, ignore), element]
      : [element];
  });
}

// Ignore small badges and captions. A larger painted layer hides the image.
function isCovered(target: Element, above: Element[]): boolean {
  const bounds = target.getBoundingClientRect();
  return above.some((element) => {
    if (element.contains(target)) {
      return false;
    }
    const box = element.getBoundingClientRect();
    // Readers can stack a canvas exactly over the page.
    const fullLayer =
      element instanceof HTMLCanvasElement && isWithin(bounds, box);
    return (fullLayer || !isWithin(box, bounds)) && paints(element);
  });
}

function isWithin(inner: DOMRect, outer: DOMRect): boolean {
  return (
    inner.left >= outer.left - 1 &&
    inner.top >= outer.top - 1 &&
    inner.right <= outer.right + 1 &&
    inner.bottom <= outer.bottom + 1
  );
}

function paints(element: Element): boolean {
  const style = getComputedStyle(element);
  if (
    style.opacity === "0" ||
    (element instanceof HTMLCanvasElement &&
      !element.checkVisibility({ checkOpacity: true }))
  ) {
    return false;
  }
  return (
    REPLACED_ELEMENTS.has(element.localName) ||
    style.backgroundImage !== "none" ||
    !isTransparent(style.backgroundColor) ||
    (element instanceof HTMLCanvasElement &&
      sampleCanvas(element, CANVAS_SAMPLE_AGE_MS).kind !== "transparent")
  );
}

function isTransparent(color: string): boolean {
  return (
    color === "transparent" ||
    /^rgba\(.*,\s*0\)$/.test(color) ||
    /\/\s*0\)$/.test(color)
  );
}

function isSelectableImage(image: Element): image is ImageElement {
  if (!(image instanceof HTMLImageElement || image instanceof HTMLCanvasElement)) {
    return false;
  }
  const rect = image.getBoundingClientRect();
  if (rect.width < MIN_IMAGE_SIZE || rect.height < MIN_IMAGE_SIZE) {
    return false;
  }
  if (image instanceof HTMLImageElement) {
    return Boolean(image.currentSrc || image.src);
  }
  if (!image.checkVisibility({ checkOpacity: true })) {
    return false;
  }
  // An unreadable canvas can still be captured from a screenshot.
  const { kind } = sampleCanvas(image, CANVAS_SAMPLE_AGE_MS);
  return kind === "picture" || kind === "unreadable";
}
