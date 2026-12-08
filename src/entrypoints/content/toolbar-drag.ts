import { t } from "@/shared/i18n";
import type { CornerPosition, Rect, Viewport } from "@/shared/types";
import { DRAG_HANDLE_ICON } from "./icons";

// A handle that moves a toolbar with the pointer or the arrow keys. `move` gets
// the new top-left corner in window coordinates, and keeps the toolbar on screen.
// `done` runs when a drag or a key press ends.
export function createToolbarDragHandle(
  bar: HTMLElement,
  move: (x: number, y: number) => void,
  done?: () => void,
): HTMLButtonElement {
  const handle = document.createElement("button");
  handle.type = "button";
  handle.className = "ocr-translate-overlay-icon-button ocr-translate-overlay-drag";
  handle.innerHTML = DRAG_HANDLE_ICON;
  handle.title = t("overlayMoveToolbar");
  handle.setAttribute("aria-label", handle.title);

  let drag:
    | { pointerId: number; x: number; y: number; left: number; top: number }
    | undefined;

  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !event.isPrimary || drag) {
      return;
    }
    drag = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: bar.offsetLeft,
      top: bar.offsetTop,
    };
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("is-dragging");
    event.preventDefault();
  });
  handle.addEventListener("pointermove", (event) => {
    if (drag?.pointerId !== event.pointerId) {
      return;
    }
    move(drag.left + event.clientX - drag.x, drag.top + event.clientY - drag.y);
  });
  const stopDragging = (event: PointerEvent): void => {
    if (drag?.pointerId !== event.pointerId) {
      return;
    }
    drag = undefined;
    handle.classList.remove("is-dragging");
    if (handle.hasPointerCapture(event.pointerId)) {
      handle.releasePointerCapture(event.pointerId);
    }
    done?.();
  };
  handle.addEventListener("pointerup", stopDragging);
  handle.addEventListener("pointercancel", stopDragging);
  handle.addEventListener("lostpointercapture", stopDragging);
  handle.addEventListener("keydown", (event) => {
    const step = event.shiftKey ? 40 : 10;
    let x = bar.offsetLeft;
    let y = bar.offsetTop;
    switch (event.key) {
      case "ArrowLeft":
        x -= step;
        break;
      case "ArrowRight":
        x += step;
        break;
      case "ArrowUp":
        y -= step;
        break;
      case "ArrowDown":
        y += step;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    move(x, y);
    done?.();
  });
  return handle;
}

// The window corner nearest to `rect`, and its distance from that corner's
// edges.
export function toCornerPosition(rect: Rect, view: Viewport): CornerPosition {
  const right = view.width - rect.x - rect.width;
  const bottom = view.height - rect.y - rect.height;
  return {
    right: right < rect.x,
    bottom: bottom < rect.y,
    x: Math.max(0, Math.min(rect.x, right)),
    y: Math.max(0, Math.min(rect.y, bottom)),
  };
}

// The top-left corner of a toolbar of `size` at `position`, kept at least
// `margin` inside the window.
export function fromCornerPosition(
  position: CornerPosition,
  size: Viewport,
  view: Viewport,
  margin: number,
): { x: number; y: number } {
  const x = position.right ? view.width - size.width - position.x : position.x;
  const y = position.bottom ? view.height - size.height - position.y : position.y;
  const maxX = Math.max(margin, view.width - size.width - margin);
  const maxY = Math.max(margin, view.height - size.height - margin);
  return {
    x: Math.min(Math.max(x, margin), maxX),
    y: Math.min(Math.max(y, margin), maxY),
  };
}
