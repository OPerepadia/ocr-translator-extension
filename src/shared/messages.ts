import type {
  EncodedImage,
  LangCode,
  PipelineOcrResult,
  PipelineResult,
  PipelineStatus,
  Rect,
  SerializedError,
  TranslationContextLine,
  Viewport,
} from "./types";

export type OcrImageSource =
  | { rect: Rect; viewport: Viewport }
  | { imageUrl: string };

// Popup, shortcut or menu -> content (top frame), or content (iframe) ->
// background -> content (top frame): pick a screen region to translate.
interface StartSelectionMessage {
  type: "START_SELECTION";
}

// Content (iframe) -> background -> content (top frame): the image an
// iframe found at a point region selection asked about. The background adds
// the iframe's ID. `image` is absent when nothing is there.
interface FrameImageAtPointMessage {
  type: "FRAME_IMAGE_AT_POINT";
  probeId: number;
  frameId?: number;
  image?: { rect: Rect; point: { x: number; y: number } };
}

// Content (top frame) -> background -> content (iframe `frameId`):
// translate the image at `point`, picked during region selection.
interface TranslateFrameImageMessage {
  type: "TRANSLATE_FRAME_IMAGE";
  frameId: number;
  point: { x: number; y: number };
}

/** Messages the background handles (runtime.sendMessage). */
export type BackgroundRequest =
  | StartSelectionMessage
  | FrameImageAtPointMessage
  | TranslateFrameImageMessage
  // Content -> background: run the pipeline over a region or an image. The
  // response resolves to a PipelineResult, and a failure rejects it — neither
  // comes back as a message of its own.
  | ({ type: "OCR_TRANSLATE_REQUEST"; requestId: string } & OcrImageSource)
  // Content -> background: start loading the OCR worker and model while the user
  // is still doing the selection, so recognition can begin as soon as the
  // screenshot is ready. Fire-and-forget; failures surface on the real request.
  | {
      type: "PRELOAD_OCR";
    }
  // Content -> background: open the extension's options page. Content scripts
  // can't call runtime.openOptionsPage themselves, so the background does it.
  | {
      type: "OPEN_OPTIONS";
      section?: "translation";
    }
  // Content -> background: the pixels of this frame's last capture, so the
  // overlay can paint the region it was recognized from instead of leaving its
  // boxes over a page that may have moved on. The response resolves to a
  // CaptureSnapshotResponse, whose snapshot is absent once the capture is gone.
  | {
      type: "GET_CAPTURE_SNAPSHOT";
    }
  // Content -> background: list the languages the active translation provider
  // can translate into. The response resolves to an array of language codes.
  | {
      type: "GET_TARGET_LANGUAGES";
    }
  // Content -> background: list the source languages supported by the packaged
  // recognizers and which one is currently selected.
  | {
      type: "GET_OCR_SOURCE_LANGUAGES";
    }
  // Content -> background: list the available translation providers and which one
  // is currently selected. The response resolves to a TranslationProvidersResponse.
  | {
      type: "GET_TRANSLATION_PROVIDERS";
    }
  // Content -> background: fetch Google TTS audio for the selected text.
  | {
      type: "SPEAK_REQUEST";
      text: string;
      lang: LangCode;
    }
  // Content -> background: re-translate already-recognized text into a new
  // target language (after the user changes it in the popup). Persists the new
  // target as the default. The response resolves to a PipelineResult.
  | {
      type: "RETRANSLATE_REQUEST";
      requestId: string;
      text: string;
      targetLang: LangCode;
    }
  // Content -> background: re-run OCR on the last captured image for a different
  // source language or OCR model, then translate. The background chooses the
  // recognizer and saves both as the defaults for future captures. A language
  // the new model can't read falls back to Auto. The pixels stay in
  // the background's capture store: Chrome serializes messages as JSON, so a
  // Blob would not survive the trip.
  | {
      type: "RERECOGNIZE_REQUEST";
      requestId: string;
      sourceLang: LangCode | "auto";
      ocrProviderId?: string;
    }
  // Content -> background: switch the active translation provider (picked in the
  // panel) and re-translate already-recognized text with it. Persists the
  // provider as the new default. The response resolves to a PipelineResult.
  | {
      type: "SWITCH_PROVIDER_REQUEST";
      requestId: string;
      providerId: string;
      text: string;
    }
  // Content -> background: read the text currently inside a screen region. The
  // live translation loop sends this repeatedly. `mask` is a viewport rect
  // (the live panel, when it overlaps the region) to blank out first, so the
  // panel's own text is never read back. The response resolves to a
  // LiveFrameResponse.
  | {
      type: "LIVE_FRAME_REQUEST";
      requestId: string;
      sessionId: string;
      rect: Rect;
      viewport: Viewport;
      mask?: Rect;
      /** Lines thinner than this share of the region's height are not read.
       * Absent until the session has learned how thick its text is. */
      minLineThickness?: number;
    }
  // Content -> background: read the text in a live region the content script
  // took from a video's own frame. The extension's panel is never in it, so
  // nothing is masked. The response resolves to a LiveImageResponse.
  | {
      type: "LIVE_IMAGE_REQUEST";
      requestId: string;
      sessionId: string;
      image: EncodedImage;
      /** Lines thinner than this, in pixels of `image`, are not read. Absent
       * until the session has learned how thick its text is. */
      minLineThickness?: number;
    }
  // Content -> background: translate text the live loop read. `context` holds
  // the lines shown just before it and their translations, so a sentence split
  // over several subtitles can be translated as one. Unlike RETRANSLATE_REQUEST it leaves the saved
  // settings alone. The response resolves to a LiveTranslationResponse.
  | {
      type: "LIVE_TRANSLATE_REQUEST";
      requestId: string;
      text: string;
      context: TranslationContextLine[];
    }
  // Content (top frame) -> background: the page started or stopped live
  // translation or translating its images. Shows or clears the toolbar mark.
  | {
      type: "SET_TOOLBAR_MARK";
      on: boolean;
    }
  // Content -> background: live translation ended; forget its last frame and
  // model.
  | {
      type: "LIVE_STOP";
      sessionId: string;
    }
  // Content -> background: read and translate one image for "translate all
  // images". Uses the saved settings, except for the source language picked in
  // the bar and a model picked for this image after an error. Saves nothing.
  // The response resolves to a PageImageResponse.
  | {
      type: "PAGE_IMAGE_REQUEST";
      requestId: string;
      imageUrl: string;
      /** The CSS size the image is shown at. Sets the snapshot's resolution. */
      displaySize: { width: number; height: number };
      sourceLang?: LangCode | "auto";
      ocrProviderId?: string;
    }
  // Content -> background: translate the text of a page image again, after the
  // target language or provider changed or the text was corrected. `sourceLang`
  // and `ocrProviderId` are what the image was read with. Saves nothing. The
  // response resolves to a PipelineResult.
  | {
      type: "PAGE_IMAGE_TRANSLATE_REQUEST";
      requestId: string;
      text: string;
      sourceLang: LangCode | "auto";
      ocrProviderId?: string;
    }
  // Content -> background: save the source language, target language or
  // translation provider picked for all page images. The background may adjust
  // the choice, so the page reads the settings again afterwards.
  | {
      type: "SAVE_TRANSLATION_CHOICE";
      sourceLang?: LangCode | "auto";
      targetLang?: LangCode;
      providerId?: string;
    }
  // Content or popup -> background: whether a tab translates its images
  // automatically. The content script leaves out `tabId` to ask about its own
  // tab. The response resolves to a boolean.
  | {
      type: "GET_PAGE_IMAGES_AUTO";
      tabId?: number;
    }
  // Content or popup -> background: turn "Translate all images" on or off for
  // a tab, and start or stop it there. Without `tabId`, the sender's tab.
  | {
      type: "SET_PAGE_IMAGES_AUTO";
      tabId?: number;
      enabled: boolean;
    }
  // Content -> background: abort the in-flight pipeline
  // so an abandoned recognition stops occupying the single OCR worker.
  | {
      type: "CANCEL_REQUEST";
      requestId: string;
    };

/** Messages a content script handles (tabs.sendMessage). */
export type ContentMessage =
  | StartSelectionMessage
  | FrameImageAtPointMessage
  | TranslateFrameImageMessage
  // Popup -> content: checks that the content script runs in the tab.
  | {
      type: "PING";
    }
  // Background -> content (top frame): whether the page runs live translation
  // or translates its images. Resolves to a boolean.
  | {
      type: "GET_TOOLBAR_MARK";
    }
  // Popup or shortcut -> content (top frame): pick a screen region to
  // translate continuously.
  | {
      type: "START_LIVE_SELECTION";
    }
  | {
      type: "START_IMAGE_TRANSLATION";
      imageUrl: string;
    }
  // Background -> content (top frame): translate the large images on the page.
  | {
      type: "START_PAGE_IMAGES";
    }
  // Background -> content (top frame): stop translating images and remove the
  // translations.
  | {
      type: "STOP_PAGE_IMAGES";
    }
  // Background -> content tab: which pipeline step is running, so the loading
  // popup can show the current status (recognizing, translating, …).
  | {
      type: "OCR_TRANSLATE_STATUS";
      requestId: string;
      status: PipelineStatus;
    }
  // Background -> content tab: the OCR step has completed, while translation may
  // still be running. Lets the panel replace stale recognized text immediately.
  | {
      type: "OCR_TRANSLATE_OCR_RESULT";
      requestId: string;
      ocr: PipelineOcrResult;
    };

export type BackgroundRequestOf<T extends BackgroundRequest["type"]> = Extract<
  BackgroundRequest,
  { type: T }
>;

/** tabs.sendMessage, narrowed to the messages a content script handles. */
export type SendToContent = (
  tabId: number,
  message: ContentMessage,
  options?: { frameId?: number },
) => Promise<unknown>;

export interface OcrSourceLanguagesResponse {
  /** The languages the current OCR provider can read. */
  languages: Array<{ id: string }>;
  currentId: string;
  providers: Array<{ id: string }>;
  currentProviderId: string;
}

export interface TranslationProvidersResponse {
  providers: Array<{ id: string }>;
  currentId: string;
}

export interface PageImageResponse {
  result: PipelineResult;
  /** The OCR source language and model the image was read with. */
  sourceLang: string;
  ocrProviderId: string;
  /** The image at its shown size, to color the cards. Absent without text. */
  snapshot?: EncodedImage;
}

export interface CaptureSnapshotResponse {
  /** Absent when the frame has no retained capture — the event page can unload
   * between the capture and the request. */
  snapshot?: EncodedImage;
}

export type LiveFrameResponse =
  /** The sending tab was not the visible one, or the region was out of view,
   * so nothing was captured. */
  | { status: "hidden" }
  | {
      status: "ok";
      /** Empty when the region holds no readable text. */
      text: string;
      /** The region looked the same as at the last read, so `text` is that
       * read's result and no recognition ran. */
      unchanged: boolean;
      /** The thickest line in `text`, as a share of the region's height.
       * Absent when `text` is empty or `unchanged`: the session learns from
       * the first read with text, which is never an unchanged one. */
      lineThickness?: number;
    };

export interface LiveImageResponse {
  /** Empty when the image holds no readable text. */
  text: string;
  /** The thickest line in `text`, in pixels of the image. Absent when `text`
   * is empty. */
  lineThickness?: number;
}

export type LiveTranslationResponse = Pick<
  PipelineResult,
  "translation" | "translationStatus"
>;

export interface SpeakResponse {
  audioChunks: string[];
}

// Error name used when an image could not be downloaded.
export const IMAGE_LOAD_ERROR = "ImageLoadError";

export function serializeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    return {
      message: error.message,
      name: error.name,
      stack: error.stack,
    };
  }

  return {
    message: String(error),
  };
}

export function deserializeError(error: SerializedError): Error {
  const reconstructed = new Error(error.message);
  if (error.name) {
    reconstructed.name = error.name;
  }
  if (error.stack) {
    reconstructed.stack = error.stack;
  }
  return reconstructed;
}
