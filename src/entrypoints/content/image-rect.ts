import type { Rect } from "@/shared/types";
import { getRenderedImageRect } from "./overlay-layout";

export type ImageElement = HTMLImageElement | HTMLCanvasElement;

// Pictures smaller than this are icons and thumbnails.
export const MIN_PICTURE_SIZE = 250;

export function pictureSize(image: ImageElement) {
  return image instanceof HTMLImageElement
    ? { width: image.naturalWidth, height: image.naturalHeight }
    : { width: image.width, height: image.height };
}

// Where an image or canvas draws its picture, without object-fit bars. With
// object-fit: cover or none this can reach past the element, which shows only
// part of it. Undefined while the image has no size.
export function renderedImageRect(image: ImageElement): Rect | undefined {
  const rect = image.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return undefined;
  }
  const style = getComputedStyle(image);
  const size = pictureSize(image);
  return getRenderedImageRect({
    elementRect: {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
    },
    naturalWidth: size.width,
    naturalHeight: size.height,
    objectFit: style.objectFit,
    objectPosition: style.objectPosition,
  });
}

/** An element that cuts off what is drawn past its edges, on one or both axes. */
export interface ImageClipper {
  element: Element;
  x: boolean;
  y: boolean;
}

// The elements that cut off part of an image: the image itself, which crops a
// picture larger than it, and the ancestors that hide their overflow, such as
// a row of images that scrolls sideways. The window is not one of them: what it
// hides is only scrolled out of view.
export function imageClippers(image: ImageElement): ImageClipper[] {
  const clippers: ImageClipper[] = [{ element: image, x: true, y: true }];
  // An absolutely placed element escapes the overflow of ancestors below its
  // containing block, and a fixed one escapes all of them unless one holds it.
  let placement = getComputedStyle(image).position;
  for (
    let element = layoutParent(image);
    element && element !== document.body && element !== document.documentElement;
    element = layoutParent(element)
  ) {
    const style = getComputedStyle(element);
    const holdsFixed =
      style.transform !== "none" ||
      style.filter !== "none" ||
      style.perspective !== "none" ||
      /paint|layout|strict|content/.test(style.contain);
    const holdsAbsolute = holdsFixed || style.position !== "static";
    if (
      (placement === "fixed" && !holdsFixed) ||
      (placement === "absolute" && !holdsAbsolute)
    ) {
      continue;
    }
    placement = style.position;
    // Inline boxes and boxless elements do not clip.
    if (style.display === "inline" || style.display === "contents") {
      continue;
    }
    const paint = /paint|strict|content/.test(style.contain);
    const x = paint || style.overflowX !== "visible";
    const y = paint || style.overflowY !== "visible";
    if (x || y) {
      clippers.push({ element, x, y });
    }
  }
  return clippers;
}

// The part of `rect` that the clippers leave in view. Undefined when nothing is.
export function clipRect(
  rect: Rect,
  clippers: readonly ImageClipper[],
): Rect | undefined {
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;
  for (const { element, x, y } of clippers) {
    const box = element.getBoundingClientRect();
    // The image crops at its own edge; an ancestor at the inside of its
    // border, without its scrollbars.
    const own =
      element instanceof HTMLImageElement || element instanceof HTMLCanvasElement;
    const boxLeft = own ? box.left : box.left + element.clientLeft;
    const boxTop = own ? box.top : box.top + element.clientTop;
    if (x) {
      left = Math.max(left, boxLeft);
      right = Math.min(right, own ? box.right : boxLeft + element.clientWidth);
    }
    if (y) {
      top = Math.max(top, boxTop);
      bottom = Math.min(bottom, own ? box.bottom : boxTop + element.clientHeight);
    }
  }
  return right > left && bottom > top
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : undefined;
}

// `visible` when it leaves out part of `rect`, so there is something to clip.
export function cutOffPart(rect: Rect, visible: Rect | undefined): Rect | undefined {
  if (!visible) {
    return undefined;
  }
  const cut =
    visible.x > rect.x + 0.5 ||
    visible.y > rect.y + 0.5 ||
    visible.x + visible.width < rect.x + rect.width - 0.5 ||
    visible.y + visible.height < rect.y + rect.height - 0.5;
  return cut ? visible : undefined;
}

// The part of an image's picture the page shows, in viewport coordinates.
// Undefined when the page hides all of it.
export function visibleImageRect(image: ImageElement): Rect | undefined {
  const rect = renderedImageRect(image);
  return rect && clipRect(rect, imageClippers(image));
}

// The parent in the rendered tree: a slotted element sits in its slot, and a
// shadow root's top elements sit in its host.
function layoutParent(element: Element): Element | null {
  if (element.assignedSlot) {
    return element.assignedSlot;
  }
  if (element.parentElement) {
    return element.parentElement;
  }
  const root = element.getRootNode();
  return root instanceof ShadowRoot ? root.host : null;
}
