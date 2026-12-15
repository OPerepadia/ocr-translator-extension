import { t } from "@/shared/i18n";
import { IMAGE_LOAD_ERROR } from "@/shared/messages";
import type { ImageElement } from "./image-rect";

export type ImageSource = string | HTMLCanvasElement;

export function imageSource(image: ImageElement): ImageSource {
  return image instanceof HTMLImageElement ? image.currentSrc || image.src : image;
}

// Read the canvas at its original resolution, without the page's controls.
export async function imageRequestUrl(source: ImageSource): Promise<string> {
  if (source instanceof HTMLCanvasElement) {
    try {
      const blob = await new Promise<Blob | null>((resolve) =>
        source.toBlob(resolve),
      );
      if (blob) {
        return await readAsDataUrl(blob);
      }
    } catch {
      // The browser can block reading a canvas drawn from another origin.
    }
    const error = new Error(t("errorCouldNotReadCanvas"));
    error.name = IMAGE_LOAD_ERROR;
    throw error;
  }

  // The background cannot fetch this frame's blob URLs or Firefox file URLs.
  if (!/^(blob|file):/.test(source)) {
    return source;
  }
  try {
    const response = await fetch(source);
    return await readAsDataUrl(await response.blob());
  } catch (error) {
    // Only the background can fetch file URLs in Chrome.
    if (source.startsWith("file:")) {
      return source;
    }
    throw error;
  }
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    // FileReader also handles Firefox's page-owned Blob wrappers.
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
