import type { Rect } from "@/shared/types";

export interface QueuedImage {
  /** Viewport rect of the picture. */
  rect: Rect;
  /** Higher goes first, e.g. an image the user retried or corrected. */
  priority: number;
  /** Lower goes first among equals: the order the images were found in. */
  order: number;
}

/** How far a rect is from the viewport, in pixels. 0 when they overlap. */
export function distanceToView(
  rect: Rect,
  view: { width: number; height: number },
): number {
  const dx = Math.max(0, -(rect.x + rect.width), rect.x - view.width);
  const dy = Math.max(0, -(rect.y + rect.height), rect.y - view.height);
  return Math.hypot(dx, dy);
}

/** How much of an image the view shows, from 0 to 1. An image bigger than the
 * view counts as fully shown when it fills the view. */
export function shownPart(
  rect: Rect,
  view: { width: number; height: number },
): number {
  const axis = (start: number, size: number, viewSize: number): number => {
    const overlap = Math.min(start + size, viewSize) - Math.max(start, 0);
    return Math.max(0, overlap) / Math.max(1, Math.min(size, viewSize));
  };
  return (
    axis(rect.x, rect.width, view.width) * axis(rect.y, rect.height, view.height)
  );
}

/** The image to read next: one the user retried or corrected first, then the
 * one nearest the view, then the one the view shows most, then the one found
 * first. -1 when there is none. */
export function nextImageIndex(
  images: readonly QueuedImage[],
  view: { width: number; height: number },
): number {
  let best = -1;
  let bestDistance = 0;
  let bestShown = 0;
  images.forEach((image, index) => {
    const distance = distanceToView(image.rect, view);
    const shown = distance === 0 ? shownPart(image.rect, view) : 0;
    const current = images[best];
    if (
      !current ||
      image.priority > current.priority ||
      (image.priority === current.priority &&
        (distance < bestDistance ||
          (distance === bestDistance &&
            (shown > bestShown ||
              (shown === bestShown && image.order < current.order)))))
    ) {
      best = index;
      bestDistance = distance;
      bestShown = shown;
    }
  });
  return best;
}

/** The images that may be read now: those on screen, any the user retried
 * or corrected, and the `ahead` nearest ones off screen, read or not. The
 * rest wait until a scroll brings them closer. */
export function imagesInReach(
  images: readonly QueuedImage[],
  view: { width: number; height: number },
  ahead: number,
): Set<number> {
  const reach = new Set<number>();
  const offScreen: { index: number; distance: number; order: number }[] = [];
  images.forEach((image, index) => {
    const distance = distanceToView(image.rect, view);
    if (distance === 0 || image.priority > 0) {
      reach.add(index);
    } else {
      offScreen.push({ index, distance, order: image.order });
    }
  });
  offScreen
    .sort((a, b) => a.distance - b.distance || a.order - b.order)
    .slice(0, ahead)
    .forEach(({ index }) => reach.add(index));
  return reach;
}
