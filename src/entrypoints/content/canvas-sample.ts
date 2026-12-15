const SAMPLE_SIZE = 128;

export interface CanvasSample {
  kind: "transparent" | "solid" | "picture" | "unreadable";
  /** Only pictures need a hash to detect page turns. */
  hash?: number;
}

let context: CanvasRenderingContext2D | null = null;
const recent = new WeakMap<
  HTMLCanvasElement,
  { at: number; width: number; height: number; sample: CanvasSample }
>();

// Pointer moves can reuse a recent sample. The page watcher always takes a new one.
export function sampleCanvas(canvas: HTMLCanvasElement, maxAgeMs = 0): CanvasSample {
  const now = performance.now();
  const { width, height } = canvas;
  const cached = recent.get(canvas);
  if (
    cached &&
    now - cached.at < maxAgeMs &&
    width === cached.width &&
    height === cached.height
  ) {
    return cached.sample;
  }
  const sample = readSample(canvas);
  recent.set(canvas, { at: now, width, height, sample });
  return sample;
}

function readSample(canvas: HTMLCanvasElement): CanvasSample {
  if (!canvas.width || !canvas.height) {
    return { kind: "transparent" };
  }
  // Asking the page's canvas for a 2D context could prevent it from using WebGL.
  if (!context) {
    const copy = document.createElement("canvas");
    copy.width = copy.height = SAMPLE_SIZE;
    context = copy.getContext("2d", { willReadFrequently: true });
    if (!context) {
      return { kind: "unreadable" };
    }
    context.imageSmoothingQuality = "high";
  }
  let data: Uint8ClampedArray;
  try {
    context.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    context.drawImage(canvas, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    data = context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data;
  } catch {
    // In Firefox, resizing a copy of a blocked canvas still leaves it unreadable.
    context = null;
    return { kind: "unreadable" };
  }

  const pixels = new Uint32Array(data.buffer);
  if (pixels.every((pixel) => pixel === pixels[0])) {
    return { kind: data[3] === 0 ? "transparent" : "solid" };
  }
  // FNV-1a keeps a fingerprint without retaining the pixels.
  let hash = 2166136261;
  for (let i = 0; i < data.length; i++) {
    hash = Math.imul(hash ^ data[i], 16777619);
  }
  return { kind: "picture", hash };
}
