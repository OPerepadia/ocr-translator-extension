import { sampleCanvas, type CanvasSample } from "./canvas-sample";

// Drawing pixels fires no load or mutation event.
const SAMPLE_INTERVAL_MS = 450;
// A zero threshold also counts canvases touching the viewport edge.
const MIN_INTERSECTION = 0.001;

interface PageSample extends CanvasSample {
  width: number;
  height: number;
  ready: boolean;
}

export function watchPageCanvases(
  isCandidate: (canvas: HTMLCanvasElement) => boolean,
  onChange: (canvas: HTMLCanvasElement, ready: boolean) => void,
  onMove: () => void,
) {
  const nearby = new Set<HTMLCanvasElement>();
  const visible = new Set<HTMLCanvasElement>();
  const samples = new Map<HTMLCanvasElement, PageSample>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  // scrollMargin also reaches the next page inside a scrolling panel.
  const readAhead = new IntersectionObserver(onNearby, {
    threshold: MIN_INTERSECTION,
    ...("scrollMargin" in IntersectionObserver.prototype
      ? { scrollMargin: "100%" }
      : { rootMargin: "100%" }),
  });
  const viewport = new IntersectionObserver(onVisibility, {
    threshold: MIN_INTERSECTION,
  });

  function onNearby(entries: IntersectionObserverEntry[]): void {
    for (const entry of entries) {
      const canvas = entry.target as HTMLCanvasElement;
      if (entry.intersectionRatio >= MIN_INTERSECTION) {
        nearby.add(canvas);
        if (!timer && !document.hidden && !samples.has(canvas)) {
          check(canvas);
        }
      } else {
        nearby.delete(canvas);
        if (!samples.get(canvas)?.ready) {
          samples.delete(canvas);
        }
      }
    }
    scheduleCheck();
    onMove();
  }

  function onVisibility(entries: IntersectionObserverEntry[]): void {
    for (const entry of entries) {
      const canvas = entry.target as HTMLCanvasElement;
      if (entry.intersectionRatio >= MIN_INTERSECTION) {
        visible.add(canvas);
        // A reader may have reused a page while it was off screen.
        if (samples.get(canvas)?.ready && !document.hidden) {
          check(canvas);
        }
      } else {
        visible.delete(canvas);
      }
    }
    scheduleCheck();
    onMove();
  }

  function scheduleCheck(): void {
    if (nearby.size && !timer) {
      timer = setTimeout(checkNearby, SAMPLE_INTERVAL_MS);
    }
  }

  function checkNearby(): void {
    timer = undefined;
    // Once queued, a page only needs checking while on screen.
    const pending = [...nearby].filter(
      (canvas) => visible.has(canvas) || !samples.get(canvas)?.ready,
    );
    if (!pending.length) {
      return;
    }
    if (!document.hidden) {
      pending.forEach(check);
    }
    scheduleCheck();
  }

  function check(canvas: HTMLCanvasElement): void {
    const previous = samples.get(canvas);
    const sample =
      isCandidate(canvas) &&
      canvas.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        ? sampleCanvas(canvas)
        : undefined;
    if (
      previous &&
      sample?.kind === previous.kind &&
      sample.hash === previous.hash &&
      canvas.width === previous.width &&
      canvas.height === previous.height
    ) {
      if (sample.kind === "picture" && !previous.ready) {
        previous.ready = true;
        onChange(canvas, true);
      }
      return;
    }

    // A reader can reuse the same canvas for a different page.
    if (previous?.ready) {
      onChange(canvas, false);
    }
    // A drawn or cleared layer can hide or uncover another image.
    if (previous?.kind === "transparent" || sample?.kind === "transparent") {
      onMove();
    }
    if (sample) {
      samples.set(canvas, {
        width: canvas.width,
        height: canvas.height,
        ...sample,
        ready: false,
      });
    } else {
      samples.delete(canvas);
    }
  }

  return {
    scan() {
      for (const canvas of samples.keys()) {
        if (!canvas.isConnected) {
          samples.delete(canvas);
        }
      }
      for (const canvas of document.querySelectorAll("canvas")) {
        readAhead.observe(canvas);
        viewport.observe(canvas);
      }
    },
    isNearby: (canvas: HTMLCanvasElement) => nearby.has(canvas),
    close() {
      for (const observer of [readAhead, viewport]) {
        observer.takeRecords();
        observer.disconnect();
      }
      clearTimeout(timer);
      nearby.clear();
      visible.clear();
      samples.clear();
    },
  };
}
