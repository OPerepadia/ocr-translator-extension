import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deserializeError } from "../shared/messages";
import type { SerializedError } from "../shared/types";
import {
  createCaptureStore,
  type CaptureRecord,
  type CaptureStore,
} from "./capture-store";
import { startRouter, type RouterDependencies } from "./router";

type MessageListener = (
  message: unknown,
  sender: unknown,
  sendResponse: (response: unknown) => void,
) => boolean | undefined;

type ResponseEnvelope =
  | { ok: true; value: unknown }
  | { ok: false; error: SerializedError };

// Drives a listener the way the browser does, so assertions read against what
// a sender actually observes.
function invoke(
  listener: MessageListener | undefined,
  message: unknown,
  sender: unknown,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!listener) {
      reject(new Error("startRouter registered no message listener."));
      return;
    }
    listener(message, sender, (response) => {
      const envelope = response as ResponseEnvelope;
      if (envelope.ok) {
        resolve(envelope.value);
      } else {
        reject(deserializeError(envelope.error));
      }
    });
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("background router", () => {
  let captureStore: CaptureStore;

  beforeEach(() => {
    captureStore = createCaptureStore({ factory: new IDBFactory() });
  });

  it("registers immediately and waits for localization before handling requests", async () => {
    let listener: MessageListener | undefined;
    let resolveLocale!: () => void;
    const localeReady = new Promise<void>((resolve) => { resolveLocale = resolve; });
    const sendMessage = vi.fn(async () => undefined);
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: (next: MessageListener) => { listener = next; },
        },
      },
      tabs: { sendMessage },
    });
    startRouter({} as RouterDependencies, localeReady);
    expect(listener).toBeDefined();
    const response = invoke(listener, { type: "START_SELECTION" }, { tab: { id: 7 } });
    await Promise.resolve();
    await Promise.resolve();
    expect(sendMessage).not.toHaveBeenCalled();
    resolveLocale();
    await response;
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("navigates an open options tab to the requested section", async () => {
    let listener: MessageListener | undefined;
    const updateTab = vi.fn(async () => ({}));
    const updateWindow = vi.fn(async () => ({}));
    const createTab = vi.fn(async () => ({}));
    const openOptionsPage = vi.fn(async () => {});
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getURL: vi.fn(
          (path: string) =>
            `moz-extension://example/${path.replace(/^\//, "")}`,
        ),
        getContexts: vi.fn(async () => [
          {
            contextType: "TAB",
            documentUrl: "moz-extension://example/options.html#ocr",
            tabId: 7,
            windowId: 3,
          },
        ]),
        openOptionsPage,
      },
      tabs: { create: createTab, update: updateTab },
      windows: { update: updateWindow },
    });

    startRouter({} as RouterDependencies);

    await invoke(
      listener,
      { type: "OPEN_OPTIONS", section: "translation" },
      {},
    );

    expect(openOptionsPage).not.toHaveBeenCalled();
    expect(createTab).not.toHaveBeenCalled();
    expect(updateTab).toHaveBeenCalledWith(7, {
      active: true,
      url: "moz-extension://example/options.html#translation",
    });
    expect(updateWindow).toHaveBeenCalledWith(3, { focused: true });
  });

  it("routes speech requests to the TTS service", async () => {
    let listener: MessageListener | undefined;
    const getPlatformInfo = vi.fn(async () => ({}));
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo,
      },
    });
    const speakText = vi.fn(async () => ["AUDIO"]);

    startRouter({ speakText } as unknown as RouterDependencies);

    await expect(
      invoke(
        listener,
        { type: "SPEAK_REQUEST", text: "Hello", lang: "en" },
        {},
      ),
    ).resolves.toEqual({ audioChunks: ["AUDIO"] });
    expect(speakText).toHaveBeenCalledWith("Hello", "en");
    expect(getPlatformInfo).toHaveBeenCalledOnce();
  });

  // Preload must build the provider from the same settings a capture uses, so
  // createOcrProvider hands back the cached instance instead of a second one.
  it("preloads the OCR provider configured in settings", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
    });
    const ocr = { providerId: "paddle", sourceLang: "auto" };
    const preload = vi.fn(async () => {});
    const createOcrProvider = vi.fn(() => ({ id: "paddle", preload }));

    startRouter({
      captureStore,
      settingsRepository: { get: async () => ({ ocr }) },
      createOcrProvider,
    } as unknown as RouterDependencies);
    await invoke(listener, { type: "PRELOAD_OCR" }, {});

    expect(createOcrProvider).toHaveBeenCalledWith(ocr);
    expect(preload).toHaveBeenCalledOnce();
  });

  it("releases the OCR provider after five idle minutes", async () => {
    vi.useFakeTimers();
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
    });
    const releaseOcrProvider = vi.fn();

    startRouter({
      captureStore,
      settingsRepository: { get: async () => ({ ocr: {} }) },
      createOcrProvider: () => ({ preload: async () => {} }),
      releaseOcrProvider,
    } as unknown as RouterDependencies);
    await invoke(listener, { type: "PRELOAD_OCR" }, {});

    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(releaseOcrProvider).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(releaseOcrProvider).toHaveBeenCalledOnce();
  });

  it("reports the saved default OCR source language", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
      },
    });

    startRouter({
      settingsRepository: {
        get: async () => ({
          ocr: { providerId: "paddle", sourceLang: "ja" },
          translation: { providerId: "google", targetLang: "en" },
        }),
      },
    } as unknown as RouterDependencies);

    await expect(
      invoke(listener, { type: "GET_OCR_SOURCE_LANGUAGES" }, {}),
    ).resolves.toEqual(
      expect.objectContaining({
        currentId: "ja",
        languages: expect.arrayContaining([{ id: "auto" }, { id: "ja" }]),
      }),
    );
  });

  it("reports only the languages the selected OCR model can read", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
      },
    });

    startRouter({
      settingsRepository: {
        get: async () => ({
          ocr: { providerId: "paddle-manga", sourceLang: "ru" },
          translation: { providerId: "google", targetLang: "en" },
        }),
      },
    } as unknown as RouterDependencies);

    const response = (await invoke(
      listener,
      { type: "GET_OCR_SOURCE_LANGUAGES" },
      {},
    )) as { languages: Array<{ id: string }> };
    expect(response).toEqual(
      expect.objectContaining({
        currentId: "auto",
        currentProviderId: "paddle-manga",
        providers: [{ id: "paddle" }, { id: "paddle-manga" }],
      }),
    );
    expect(response.languages).toContainEqual({ id: "ja" });
    expect(response.languages).not.toContainEqual({ id: "ru" });
  });

  it("relays iframe selection requests to the top frame", async () => {
    let listener: MessageListener | undefined;
    const sendMessage = vi.fn(async () => undefined);
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
      },
      tabs: { sendMessage },
    });

    startRouter({} as RouterDependencies);
    await invoke(listener, { type: "START_SELECTION" }, {
      tab: { id: 7 },
      frameId: 4,
    });

    expect(sendMessage).toHaveBeenCalledWith(
      7,
      { type: "START_SELECTION" },
      { frameId: 0 },
    );
  });

  it("sends an iframe's image to the top frame with the iframe's ID", async () => {
    let listener: MessageListener | undefined;
    const sendMessage = vi.fn(async () => undefined);
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
      },
      tabs: { sendMessage },
    });
    const image = {
      rect: { x: 10, y: 20, width: 100, height: 80 },
      point: { x: 5, y: 6 },
    };

    startRouter({} as RouterDependencies);
    await invoke(
      listener,
      { type: "FRAME_IMAGE_AT_POINT", probeId: 3, image },
      { tab: { id: 7 }, frameId: 4 },
    );

    expect(sendMessage).toHaveBeenCalledWith(
      7,
      { type: "FRAME_IMAGE_AT_POINT", probeId: 3, frameId: 4, image },
      { frameId: 0 },
    );
  });

  it("asks the iframe that found an image to translate it", async () => {
    let listener: MessageListener | undefined;
    const sendMessage = vi.fn(async () => undefined);
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
      },
      tabs: { sendMessage },
    });
    const message = {
      type: "TRANSLATE_FRAME_IMAGE",
      frameId: 4,
      point: { x: 5, y: 6 },
    };

    startRouter({} as RouterDependencies);
    await invoke(listener, message, { tab: { id: 7 }, frameId: 0 });

    expect(sendMessage).toHaveBeenCalledWith(7, message, { frameId: 4 });
  });

  it("invalidates the previous capture before reading settings", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
    });
    await captureStore.update("7:0", () => ({
      requestId: "previous-request",
      image: new Blob(["previous image"]),
      sourceLanguage: "ja",
    }));

    startRouter({
      captureStore,
      settingsRepository: {
        get: async () => {
          throw new Error("Settings unavailable");
        },
      },
    } as unknown as RouterDependencies);

    await expect(
      invoke(
        listener,
        {
          type: "OCR_TRANSLATE_REQUEST",
          requestId: "new-request",
          rect: { x: 10, y: 20, width: 120, height: 80 },
          viewport: { width: 800, height: 600 },
        },
        { tab: { id: 7 }, frameId: 0 },
      ),
    ).rejects.toThrow("Settings unavailable");

    const capture = await captureStore.get("7:0");
    expect(capture).toMatchObject({
      requestId: "new-request",
      sourceLanguage: "auto",
    });
    expect(capture?.image).toBeUndefined();
  });

  it("loads a selected image instead of capturing the visible tab", async () => {
    let listener: MessageListener | undefined;
    const sendMessage = vi.fn(async () => undefined);
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
      tabs: {
        sendMessage,
      },
    });
    const image = new Blob(["image"]);
    const loadImage = vi.fn(async () => image);
    const captureVisibleArea = vi.fn();
    const recognize = vi.fn(async () => ({ text: "Hello", lang: "en" }));

    startRouter({
      captureStore,
      settingsRepository: {
        get: async () => ({
          ocr: { providerId: "test", sourceLang: "ja" },
          translation: { providerId: "test", targetLang: "uk" },
        }),
      },
      loadImage,
      captureVisibleArea,
      createOcrProvider: () => ({ id: "test", recognize }),
      createTranslationProvider: () => ({
        id: "test",
        translate: async (input: { targetLang: string }) => ({
          text: "Translated",
          targetLang: input.targetLang,
        }),
      }),
      detectLanguage: async () => undefined,
    } as unknown as RouterDependencies);

    const response = await invoke(
      listener,
      {
        type: "OCR_TRANSLATE_REQUEST",
        requestId: "request-1",
        imageUrl: "https://example.com/sample.png",
      },
      {
        tab: { id: 7 },
        frameId: 4,
        url: "https://reader.example/chapter/1",
      },
    );

    expect(loadImage).toHaveBeenCalledWith(
      "https://example.com/sample.png",
      "https://reader.example/chapter/1",
    );
    expect(captureVisibleArea).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenNthCalledWith(1, 7, {
      type: "OCR_TRANSLATE_STATUS",
      requestId: "request-1",
      status: { stage: "loading" },
    });
    expect(response).toEqual(
      expect.objectContaining({ ocr: expect.any(Object) }),
    );
    await expect(captureStore.get("7:4")).resolves.toMatchObject({ image });
    expect(recognize).toHaveBeenCalledWith(
      { image, sourceLang: "ja" },
      expect.any(AbortSignal),
      expect.any(Function),
    );
    await expect(captureStore.get("7:4")).resolves.toMatchObject({
      sourceLanguage: "ja",
    });
    expect(sendMessage).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ type: "OCR_TRANSLATE_OCR_RESULT" }),
    );
    expect(sendMessage).toHaveBeenCalledWith(
      7,
      expect.objectContaining({ type: "OCR_TRANSLATE_STATUS" }),
    );
  });

  it("re-recognizes from the retained capture after a restart", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
      tabs: { sendMessage: vi.fn(async () => undefined) },
    });
    const image = new Blob(["capture"]);
    const recognize = vi.fn(async () => ({ text: "Sample" }));
    const translate = vi.fn(async (input: { targetLang: string }) => ({
      text: "Translated",
      targetLang: input.targetLang,
    }));
    let settings = {
      ocr: { providerId: "test", sourceLang: "auto" },
      translation: { providerId: "test", targetLang: "uk" },
    };

    startRouter({
      captureStore,
      settingsRepository: {
        get: async () => settings,
        set: async (next: typeof settings) => {
          settings = next;
        },
      },
      createOcrProvider: () => ({ id: "test", recognize }),
      createTranslationProvider: () => ({
        id: "test",
        translate,
      }),
      detectLanguage: async () => undefined,
    } as unknown as RouterDependencies);

    const sender = { tab: { id: 31 }, frameId: 0 };
    await captureStore.update("31:0", () => ({
      requestId: "capture-before-restart",
      image,
      sourceLanguage: "auto",
    }));

    const response = await invoke(
      listener,
      {
        type: "RERECOGNIZE_REQUEST",
        requestId: "rerecognize-after-restart",
        sourceLang: "ja",
      },
      sender,
    );

    expect(recognize).toHaveBeenCalledWith(
      { image, sourceLang: "ja" },
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(response).toEqual({
      ocr: { text: "Sample", lang: "ja" },
      translation: { text: "Translated", targetLang: "uk" },
      translationStatus: { state: "ok" },
    });
    expect(settings.ocr.sourceLang).toBe("ja");

    await invoke(
      listener,
      {
        type: "RETRANSLATE_REQUEST",
        requestId: "retranslate-after-restart",
        text: "Sample",
        targetLang: "fr",
      },
      sender,
    );
    expect(translate).toHaveBeenLastCalledWith(
      { text: "Sample", sourceLang: "ja", targetLang: "fr" },
      expect.any(AbortSignal),
    );

    await invoke(
      listener,
      {
        type: "SWITCH_PROVIDER_REQUEST",
        requestId: "switch-provider-after-restart",
        providerId: "alternate",
        text: "Sample",
      },
      sender,
    );
    expect(translate).toHaveBeenLastCalledWith(
      { text: "Sample", sourceLang: "ja", targetLang: "fr" },
      expect.any(AbortSignal),
    );
  });

  it.each([
    ["en-US", "en"],
    ["am", "en"],
  ])("resolves %s when switching providers", async (targetLang, expected) => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: { addListener: vi.fn((next: MessageListener) => { listener = next; }) },
        getPlatformInfo: vi.fn(async () => ({})),
      },
      tabs: { sendMessage: vi.fn(async () => undefined) },
    });
    const translate = vi.fn(async (input: { targetLang: string }) => ({
      text: "Translated",
      targetLang: input.targetLang,
    }));
    let settings = {
      ocr: { providerId: "test", sourceLang: "auto" },
      translation: { providerId: "google", targetLang },
    };

    startRouter({
      captureStore,
      settingsRepository: {
        get: async () => settings,
        set: async (next: typeof settings) => { settings = next; },
      },
      createTranslationProvider: () => ({
        id: "deepl",
        listTargetLanguages: () => ["en", "fr"],
        translate,
      }),
      detectLanguage: async () => undefined,
    } as unknown as RouterDependencies);

    await invoke(listener, {
      type: "SWITCH_PROVIDER_REQUEST",
      requestId: "switch-provider",
      providerId: "deepl",
      text: "Sample",
    }, { tab: { id: 31 }, frameId: 0 });

    expect(settings.translation).toEqual({ providerId: "deepl", targetLang: expected });
    expect(translate).toHaveBeenCalledWith(
      { text: "Sample", sourceLang: "auto", targetLang: expected },
      expect.any(AbortSignal),
    );
  });

  it("switches the OCR model and drops a language it can't read", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
      tabs: { sendMessage: vi.fn(async () => undefined) },
    });
    const image = new Blob(["capture"]);
    const recognize = vi.fn(async () => ({ text: "Sample" }));
    const createOcrProvider = vi.fn(() => ({ id: "test", recognize }));
    let settings = {
      ocr: { providerId: "paddle", sourceLang: "ru" },
      translation: { providerId: "test", targetLang: "uk" },
    };

    startRouter({
      captureStore,
      settingsRepository: {
        get: async () => settings,
        set: async (next: typeof settings) => {
          settings = next;
        },
      },
      createOcrProvider,
      createTranslationProvider: () => ({
        id: "test",
        translate: vi.fn(async () => ({ text: "Translated", targetLang: "uk" })),
      }),
      detectLanguage: async () => undefined,
    } as unknown as RouterDependencies);

    await captureStore.update("31:0", () => ({
      requestId: "model-capture",
      image,
      sourceLanguage: "ru",
    }));
    await invoke(
      listener,
      {
        type: "RERECOGNIZE_REQUEST",
        requestId: "model-rerecognize",
        sourceLang: "ru",
        ocrProviderId: "paddle-manga",
      },
      { tab: { id: 31 }, frameId: 0 },
    );

    expect(createOcrProvider).toHaveBeenLastCalledWith(
      expect.objectContaining({ providerId: "paddle-manga", sourceLang: "auto" }),
    );
    expect(recognize).toHaveBeenCalledWith(
      { image, sourceLang: "auto" },
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(settings.ocr).toEqual({
      providerId: "paddle-manga",
      sourceLang: "auto",
    });

    await expect(
      invoke(
        listener,
        {
          type: "RERECOGNIZE_REQUEST",
          requestId: "unreadable-language",
          sourceLang: "ru",
        },
        { tab: { id: 31 }, frameId: 0 },
      ),
    ).rejects.toThrow("Unsupported OCR source language: ru");
  });

  it("does not apply a language change to a newer capture", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
      tabs: { sendMessage: vi.fn(async () => undefined) },
    });

    const oldImage = new Blob(["old"]);
    const newImage = new Blob(["new"]);
    let record: CaptureRecord = {
      requestId: "old-capture",
      image: oldImage,
      sourceLanguage: "auto",
      updatedAt: 1,
    };
    const replacingStore: CaptureStore = {
      get: async () => record,
      update: async (_frameKey, mutate) => {
        record = {
          requestId: "new-capture",
          image: newImage,
          sourceLanguage: "auto",
          updatedAt: 2,
        };
        const next = mutate(record);
        if (next) {
          record = { ...next, updatedAt: 3 };
        }
      },
    };
    const recognize = vi.fn(async () => ({ text: "Sample" }));

    startRouter({
      captureStore: replacingStore,
      settingsRepository: {
        get: async () => ({
          ocr: { providerId: "test" },
          translation: { providerId: "test", targetLang: "uk" },
        }),
        set: vi.fn(async () => {}),
      },
      createOcrProvider: () => ({ id: "test", recognize }),
      createTranslationProvider: () => ({
        id: "test",
        translate: async () => ({ text: "Translated", targetLang: "uk" }),
      }),
      detectLanguage: async () => undefined,
    } as unknown as RouterDependencies);

    await invoke(
      listener,
      {
        type: "RERECOGNIZE_REQUEST",
        requestId: "stale-rerecognize",
        sourceLang: "ja",
      },
      { tab: { id: 31 }, frameId: 0 },
    );

    expect(recognize).toHaveBeenCalledWith(
      { image: oldImage, sourceLang: "ja" },
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(record).toMatchObject({
      requestId: "new-capture",
      image: newImage,
      sourceLanguage: "auto",
    });
  });

  // Nothing else holds the pixels now that the content script does not.
  it("refuses to re-recognize once the capture is gone", async () => {
    let listener: MessageListener | undefined;
    const getMessage = vi.fn((key: string) =>
      key === "errorCapturedImageUnavailable"
        ? "The captured image is no longer available. Please select the region again."
        : "",
    );
    vi.stubGlobal("browser", {
      i18n: { getMessage },
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
      tabs: { sendMessage: vi.fn(async () => undefined) },
    });
    const recognize = vi.fn();

    startRouter({
      captureStore,
      settingsRepository: {
        get: async () => ({
          ocr: { providerId: "test" },
          translation: { providerId: "test", targetLang: "uk" },
        }),
      },
      createOcrProvider: () => ({ id: "test", recognize }),
      createTranslationProvider: () => ({ id: "test", translate: vi.fn() }),
      detectLanguage: async () => undefined,
    } as unknown as RouterDependencies);

    await expect(
      invoke(
        listener,
        {
          type: "RERECOGNIZE_REQUEST",
          requestId: "rerecognize-without-capture",
          sourceLang: "ja",
        },
        { tab: { id: 44 }, frameId: 0 },
      ),
    ).rejects.toThrow(
      "The captured image is no longer available. Please select the region again.",
    );
    expect(getMessage).toHaveBeenCalledWith(
      "errorCapturedImageUnavailable",
      undefined,
    );
    expect(recognize).not.toHaveBeenCalled();
  });

  it("reports no snapshot when the frame has no retained capture", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
    });

    startRouter({} as RouterDependencies);

    await expect(
      invoke(listener, { type: "GET_CAPTURE_SNAPSHOT" }, {
        tab: { id: 21 },
        frameId: 0,
      }),
    ).resolves.toEqual({});
  });

  // The snapshot is only ever displayed, at the region's CSS size, so it is
  // encoded at that size rather than at the capture's own device resolution.
  it("encodes the capture at the region's displayed size", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
      tabs: { sendMessage: vi.fn(async () => undefined) },
    });
    const convertToBlob = vi.fn(
      async () => new Blob([new Uint8Array([7])], { type: "image/webp" }),
    );
    const canvasSizes: Array<{ width: number; height: number }> = [];
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 40, height: 20, close: vi.fn() })),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(width: number, height: number) {
          canvasSizes.push({ width, height });
        }

        getContext(): { drawImage: () => void } {
          return { drawImage: () => {} };
        }

        convertToBlob = convertToBlob;
      },
    );

    startRouter({
      captureStore,
      captureVisibleArea: async () => new Blob(["capture"]),
      settingsRepository: {
        get: async () => ({
          ocr: { providerId: "test" },
          translation: { providerId: "test", targetLang: "uk" },
        }),
      },
      loadImage: async () => new Blob(["image"]),
      createOcrProvider: () => ({
        id: "test",
        recognize: async () => ({ text: "Sample", lang: "en" }),
      }),
      createTranslationProvider: () => ({
        id: "test",
        translate: async (input: { targetLang: string }) => ({
          text: "Translated",
          targetLang: input.targetLang,
        }),
      }),
      detectLanguage: async () => undefined,
    } as unknown as RouterDependencies);

    const sender = { tab: { id: 22 }, frameId: 0 };
    await invoke(
      listener,
      {
        type: "OCR_TRANSLATE_REQUEST",
        requestId: "snapshot-request",
        rect: { x: 0, y: 0, width: 10, height: 5 },
        viewport: { width: 100, height: 50 },
      },
      sender,
    );

    await expect(
      invoke(listener, { type: "GET_CAPTURE_SNAPSHOT" }, sender),
    ).resolves.toEqual({
      snapshot: { data: "Bw==", mediaType: "image/webp" },
    });
    // A 40x20 capture of a 10x5 region is four times its displayed size; twice
    // is all the overlay can paint.
    expect(canvasSizes).toEqual([{ width: 20, height: 10 }]);
  });

  it("keeps capture state isolated by frame and ignores stale image loads", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
      tabs: {
        sendMessage: vi.fn(async () => undefined),
      },
    });

    const frameOneImage = new Blob(["frame-one"]);
    const frameTwoImage = new Blob(["frame-two"]);
    const slowImage = new Blob(["slow"]);
    const fastImage = new Blob(["fast"]);
    let resolveSlowImage!: (image: Blob) => void;
    const slowImageLoad = new Promise<Blob>((resolve) => {
      resolveSlowImage = resolve;
    });
    const loadImage = vi.fn((url: string) => {
      if (url.endsWith("/frame-one.png")) {
        return Promise.resolve(frameOneImage);
      }
      if (url.endsWith("/frame-two.png")) {
        return Promise.resolve(frameTwoImage);
      }
      if (url.endsWith("/slow.png")) {
        return slowImageLoad;
      }
      return Promise.resolve(fastImage);
    });
    const recognize = vi.fn(async () => ({ text: "Sample", lang: "en" }));
    let settings = {
      ocr: { providerId: "test", sourceLang: "auto" },
      translation: { providerId: "test", targetLang: "uk" },
    };

    startRouter({
      captureStore,
      settingsRepository: {
        get: async () => settings,
        set: async (next: typeof settings) => {
          settings = next;
        },
      },
      loadImage,
      createOcrProvider: () => ({ id: "test", recognize }),
      createTranslationProvider: () => ({
        id: "test",
        translate: async (input: { targetLang: string }) => ({
          text: "Translated",
          targetLang: input.targetLang,
        }),
      }),
      detectLanguage: async () => undefined,
    } as unknown as RouterDependencies);

    const capture = (requestId: string, imageUrl: string, frameId: number) =>
      invoke(
        listener,
        { type: "OCR_TRANSLATE_REQUEST", requestId, imageUrl },
        { tab: { id: 11 }, frameId },
      );

    await capture(
      "frame-one-request",
      "https://example.com/frame-one.png",
      4,
    );
    await capture(
      "frame-two-request",
      "https://example.com/frame-two.png",
      5,
    );
    await invoke(
      listener,
      {
        type: "RERECOGNIZE_REQUEST",
        requestId: "frame-one-rerecognize",
        sourceLang: "ja",
      },
      { tab: { id: 11 }, frameId: 4 },
    );

    expect(recognize).toHaveBeenLastCalledWith(
      { image: frameOneImage, sourceLang: "ja" },
      expect.any(AbortSignal),
      expect.any(Function),
    );

    const slowRequest = capture(
      "slow-request",
      "https://example.com/slow.png",
      4,
    );
    await vi.waitFor(() =>
      expect(loadImage).toHaveBeenCalledWith(
        "https://example.com/slow.png",
        undefined,
      ),
    );
    await capture("fast-request", "https://example.com/fast.png", 4);
    resolveSlowImage(slowImage);
    await slowRequest;

    await invoke(
      listener,
      {
        type: "RERECOGNIZE_REQUEST",
        requestId: "latest-rerecognize",
        sourceLang: "en",
      },
      { tab: { id: 11 }, frameId: 4 },
    );

    expect(recognize).toHaveBeenLastCalledWith(
      { image: fastImage, sourceLang: "en" },
      expect.any(AbortSignal),
      expect.any(Function),
    );
  });

  // A closed panel (or a superseding capture) must free the OCR worker instead
  // of letting the abandoned recognition run to completion.
  it("aborts an in-flight pipeline when the content script cancels it", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
      tabs: { sendMessage: vi.fn(async () => undefined) },
    });

    let recognizeSignal: AbortSignal | undefined;
    const recognize = vi.fn(
      (_input: unknown, signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          recognizeSignal = signal;
          signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );
    const translate = vi.fn();

    startRouter({
      captureStore,
      settingsRepository: {
        get: async () => ({
          ocr: { providerId: "test" },
          translation: { providerId: "test", targetLang: "uk" },
        }),
      },
      loadImage: async () => new Blob(["image"]),
      createOcrProvider: () => ({ id: "test", recognize }),
      createTranslationProvider: () => ({ id: "test", translate }),
      detectLanguage: async () => undefined,
    } as unknown as RouterDependencies);

    // Keep the rejection handled from the start; the cancel below arrives while
    // this request is still open.
    const settled = invoke(
      listener,
      {
        type: "OCR_TRANSLATE_REQUEST",
        requestId: "cancel-me",
        imageUrl: "https://example.com/sample.png",
      },
      { tab: { id: 7 }, frameId: 4 },
    ).catch((error: unknown) => error);

    await vi.waitFor(() => expect(recognize).toHaveBeenCalled());
    await invoke(
      listener,
      { type: "CANCEL_REQUEST", requestId: "cancel-me" },
      { tab: { id: 7 }, frameId: 4 },
    );

    expect(recognizeSignal?.aborted).toBe(true);
    expect((await settled) as Error).toHaveProperty("name", "AbortError");
    expect(translate).not.toHaveBeenCalled();
  });

  it("cancels only the named request", async () => {
    let listener: MessageListener | undefined;
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
      tabs: { sendMessage: vi.fn(async () => undefined) },
    });

    const signals: AbortSignal[] = [];
    const recognize = vi.fn(
      (_input: unknown, signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          signals.push(signal);
          signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );

    startRouter({
      captureStore,
      settingsRepository: {
        get: async () => ({
          ocr: { providerId: "test" },
          translation: { providerId: "test", targetLang: "uk" },
        }),
      },
      loadImage: async () => new Blob(["image"]),
      createOcrProvider: () => ({ id: "test", recognize }),
      createTranslationProvider: () => ({ id: "test", translate: vi.fn() }),
      detectLanguage: async () => undefined,
    } as unknown as RouterDependencies);

    const capture = (requestId: string, frameId: number) =>
      invoke(
        listener,
        {
          type: "OCR_TRANSLATE_REQUEST",
          requestId,
          imageUrl: "https://example.com/sample.png",
        },
        { tab: { id: 7 }, frameId },
      ).catch((error: unknown) => error);

    const first = capture("first", 4);
    const second = capture("second", 5);
    try {
      await vi.waitFor(() => expect(signals).toHaveLength(2));

      await invoke(listener, { type: "CANCEL_REQUEST", requestId: "first" }, {});

      expect((await first) as Error).toHaveProperty("name", "AbortError");
      expect(signals[1].aborted).toBe(false);
    } finally {
      await invoke(listener, { type: "CANCEL_REQUEST", requestId: "first" }, {});
      await invoke(listener, { type: "CANCEL_REQUEST", requestId: "second" }, {});
      await Promise.all([first, second]);
    }
  });

  describe("live translation", () => {
    function startLiveRouter(overrides: Record<string, unknown> = {}) {
      let listener: MessageListener | undefined;
      vi.stubGlobal("browser", {
        runtime: {
          onMessage: {
            addListener: vi.fn((next: MessageListener) => {
              listener = next;
            }),
          },
          getPlatformInfo: vi.fn(async () => ({})),
        },
      });
      const recognize = vi.fn(async (_input: unknown, _signal: AbortSignal) => ({
        text: "Hello there",
      }));
      const captureLiveFrame = vi.fn(async () => ({
        pixelRatio: 1,
        signature: { cell: 1, columns: 1, rows: 1, luma: new Uint8Array([10]) },
        toBlob: async () => new Blob(["frame"]),
      }));
      const setToolbarMark = vi.fn(async () => {});
      startRouter({
        settingsRepository: {
          get: async () => ({
            ocr: { providerId: "test", sourceLang: "auto" },
            translation: { providerId: "test", targetLang: "uk" },
          }),
        },
        setToolbarMark,
        captureLiveFrame,
        createOcrProvider: () => ({ id: "test", recognize }),
        createTranslationProvider: () => ({
          id: "test",
          translate: async ({ text }: { text: string }) => ({
            text: `translated ${text}`,
            targetLang: "uk",
          }),
        }),
        detectLanguage: async () => undefined,
        ...overrides,
      } as unknown as RouterDependencies);
      return {
        send: (message: unknown, sender: unknown) => invoke(listener, message, sender),
        recognize,
        captureLiveFrame,
        setToolbarMark,
      };
    }

    const frameRequest = {
      type: "LIVE_FRAME_REQUEST",
      requestId: "frame-1",
      sessionId: "session-1",
      rect: { x: 0, y: 0, width: 100, height: 40 },
      viewport: { width: 800, height: 600 },
    };
    const tab = { tab: { id: 7, active: true, windowId: 3 }, frameId: 0 };

    it("reads a region for the tab that sent the request", async () => {
      const { send, captureLiveFrame } = startLiveRouter();

      await expect(send(frameRequest, tab)).resolves.toEqual({
        status: "ok",
        text: "Hello there",
        unchanged: false,
      });
      expect(captureLiveFrame).toHaveBeenCalledWith(
        expect.objectContaining({ tabId: 7, windowId: 3 }),
      );
    });

    it("reports a background tab as hidden", async () => {
      const { send, captureLiveFrame } = startLiveRouter();

      await expect(
        send(frameRequest, { tab: { id: 7, active: false, windowId: 3 } }),
      ).resolves.toEqual({ status: "hidden" });
      expect(captureLiveFrame).not.toHaveBeenCalled();
    });

    it("reads a frame taken from a video without capturing the screen", async () => {
      const { send, recognize, captureLiveFrame } = startLiveRouter();

      await expect(
        send(
          {
            type: "LIVE_IMAGE_REQUEST",
            requestId: "image-1",
            sessionId: "session-1",
            image: { data: btoa("frame"), mediaType: "image/png" },
          },
          tab,
        ),
      ).resolves.toEqual({ text: "Hello there" });
      expect(recognize).toHaveBeenCalledOnce();
      expect(captureLiveFrame).not.toHaveBeenCalled();
    });

    it("translates a line without capturing anything", async () => {
      const { send, captureLiveFrame } = startLiveRouter();

      await expect(
        send({ type: "LIVE_TRANSLATE_REQUEST", requestId: "t-1", text: "Hi" }, tab),
      ).resolves.toMatchObject({
        translation: { text: "translated Hi", targetLang: "uk" },
        translationStatus: { state: "ok" },
      });
      expect(captureLiveFrame).not.toHaveBeenCalled();
    });

    it("reads the region again after the session is stopped", async () => {
      const { send, recognize } = startLiveRouter();

      await send(frameRequest, tab);
      await expect(send(frameRequest, tab)).resolves.toMatchObject({
        unchanged: true,
      });
      await send({ type: "LIVE_STOP", sessionId: "session-1" }, tab);
      await expect(send(frameRequest, tab)).resolves.toMatchObject({
        unchanged: false,
      });

      expect(recognize).toHaveBeenCalledTimes(2);
    });

    it("sets the toolbar mark of the sender's tab", async () => {
      const { send, setToolbarMark } = startLiveRouter();

      await send({ type: "SET_TOOLBAR_MARK", on: true }, tab);
      expect(setToolbarMark).toHaveBeenLastCalledWith(7, true);

      await send({ type: "SET_TOOLBAR_MARK", on: false }, tab);
      expect(setToolbarMark).toHaveBeenLastCalledWith(7, false);
    });

    it("aborts a read in progress when the content script cancels it", async () => {
      let readSignal: AbortSignal | undefined;
      const recognize = vi.fn(
        (_input: unknown, signal: AbortSignal) =>
          new Promise<never>((_resolve, reject) => {
            readSignal = signal;
            signal.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          }),
      );
      const { send } = startLiveRouter({
        createOcrProvider: () => ({ id: "test", recognize }),
      });

      const settled = send(frameRequest, tab).catch((error: unknown) => error);
      await vi.waitFor(() => expect(recognize).toHaveBeenCalled());
      await send({ type: "CANCEL_REQUEST", requestId: "frame-1" }, tab);

      expect(readSignal?.aborted).toBe(true);
      expect((await settled) as Error).toHaveProperty("name", "AbortError");
    });
  });
});

describe("page images", () => {
  let listener: MessageListener | undefined;
  let sendMessage: ReturnType<typeof vi.fn>;
  let canvasSizes: Array<{ width: number; height: number }>;

  beforeEach(() => {
    listener = undefined;
    sendMessage = vi.fn(async () => undefined);
    canvasSizes = [];
    vi.stubGlobal("browser", {
      runtime: {
        onMessage: {
          addListener: vi.fn((next: MessageListener) => {
            listener = next;
          }),
        },
        getPlatformInfo: vi.fn(async () => ({})),
      },
      tabs: { sendMessage },
    });
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 40, height: 20, close: vi.fn() })),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(width: number, height: number) {
          canvasSizes.push({ width, height });
        }

        getContext(): { drawImage: () => void } {
          return { drawImage: () => {} };
        }

        convertToBlob = async () =>
          new Blob([new Uint8Array([7])], { type: "image/webp" });
      },
    );
  });

  function start(overrides: Partial<Record<string, unknown>> = {}) {
    const captureStore = createCaptureStore({ factory: new IDBFactory() });
    const settings = {
      ocr: { providerId: "paddle", sourceLang: "auto" },
      translation: { providerId: "test", targetLang: "uk" },
    };
    const dependencies = {
      captureStore,
      settingsRepository: { get: async () => settings, set: vi.fn(async () => {}) },
      loadImage: vi.fn(async () => new Blob(["image"])),
      createOcrProvider: vi.fn(() => ({
        id: "test",
        recognize: async () => ({
          text: "Sample",
          lang: "ja",
          blocks: [{ text: "Sample", bbox: { x: 0, y: 0, width: 40, height: 20 } }],
          imageWidth: 40,
          imageHeight: 20,
        }),
      })),
      createTranslationProvider: vi.fn(() => ({
        id: "test",
        translate: vi.fn(async (input: { targetLang: string }) => ({
          text: "Translated",
          targetLang: input.targetLang,
        })),
      })),
      detectLanguage: async () => undefined,
      ...overrides,
    };
    startRouter(dependencies as unknown as RouterDependencies);
    return { ...dependencies, captureStore };
  }

  it("reads an image with the language and model picked for it and saves nothing", async () => {
    const { createOcrProvider, settingsRepository, captureStore, loadImage } = start();

    const response = await invoke(
      listener,
      {
        type: "PAGE_IMAGE_REQUEST",
        requestId: "page-1",
        imageUrl: "https://example.com/sample.png",
        displaySize: { width: 10, height: 5 },
        sourceLang: "ja",
        ocrProviderId: "paddle-manga",
      },
      { tab: { id: 7 }, frameId: 0, url: "https://reader.example/1" },
    );

    expect(loadImage).toHaveBeenCalledWith(
      "https://example.com/sample.png",
      "https://reader.example/1",
    );
    expect(createOcrProvider).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "paddle-manga", sourceLang: "ja" }),
    );
    expect(response).toMatchObject({
      result: { ocr: { text: "Sample" }, translation: { text: "Translated" } },
      sourceLang: "ja",
      ocrProviderId: "paddle-manga",
      snapshot: { data: "Bw==", mediaType: "image/webp" },
    });
    // Only colors are read from the snapshot, so it keeps the shown size.
    expect(canvasSizes).toEqual([{ width: 10, height: 5 }]);
    expect(settingsRepository.set).not.toHaveBeenCalled();
    await expect(captureStore.get("7:0")).resolves.toBeUndefined();
  });

  it("sends no snapshot for an image without text", async () => {
    start({
      createOcrProvider: () => ({
        id: "test",
        recognize: async () => ({ text: "" }),
      }),
    });

    const response = await invoke(
      listener,
      {
        type: "PAGE_IMAGE_REQUEST",
        requestId: "page-2",
        imageUrl: "https://example.com/blank.png",
        displaySize: { width: 10, height: 5 },
      },
      { tab: { id: 7 }, frameId: 0 },
    );

    expect(response).toMatchObject({ sourceLang: "auto", ocrProviderId: "paddle" });
    expect((response as { snapshot?: unknown }).snapshot).toBeUndefined();
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it("translates an image's text again with the saved target", async () => {
    const translate = vi.fn(async (input: { targetLang: string }) => ({
      text: "Translated",
      targetLang: input.targetLang,
    }));
    const { settingsRepository } = start({
      createTranslationProvider: () => ({ id: "test", translate }),
    });

    const response = await invoke(
      listener,
      {
        type: "PAGE_IMAGE_TRANSLATE_REQUEST",
        requestId: "page-3",
        text: "Sample",
        sourceLang: "ja",
      },
      { tab: { id: 7 }, frameId: 0 },
    );

    expect(translate).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Sample", sourceLang: "ja", targetLang: "uk" }),
      expect.any(AbortSignal),
    );
    expect(response).toMatchObject({
      ocr: { text: "Sample" },
      translation: { text: "Translated" },
    });
    expect(settingsRepository.set).not.toHaveBeenCalled();
  });

  it("saves a target language picked for all images", async () => {
    const { settingsRepository } = start();

    await invoke(listener, { type: "SAVE_TRANSLATION_CHOICE", targetLang: "fr" }, {});
    expect(settingsRepository.set).toHaveBeenCalledWith(
      expect.objectContaining({
        translation: { providerId: "test", targetLang: "fr" },
      }),
    );
  });

  it("saves a source language picked for all images", async () => {
    const { settingsRepository } = start();

    await invoke(listener, { type: "SAVE_TRANSLATION_CHOICE", sourceLang: "ja" }, {});
    expect(settingsRepository.set).toHaveBeenCalledWith(
      expect.objectContaining({ ocr: { providerId: "paddle", sourceLang: "ja" } }),
    );
  });

  it("keeps the source language when the model cannot read the new one", async () => {
    const { settingsRepository } = start();

    await invoke(listener, { type: "SAVE_TRANSLATION_CHOICE", sourceLang: "xx" }, {});
    expect(settingsRepository.set).not.toHaveBeenCalled();
  });

  it("keeps a provider's target within the languages it supports", async () => {
    const { settingsRepository } = start({
      createTranslationProvider: (settings: { providerId: string }) => ({
        id: settings.providerId,
        translate: vi.fn(),
        listTargetLanguages: () =>
          settings.providerId === "other" ? ["en", "de"] : ["uk"],
      }),
    });

    await invoke(
      listener,
      { type: "SAVE_TRANSLATION_CHOICE", providerId: "other" },
      {},
    );

    expect(settingsRepository.set).toHaveBeenCalledWith(
      expect.objectContaining({
        translation: {
          providerId: "other",
          targetLang: expect.stringMatching(/^(en|de)$/),
        },
      }),
    );
  });

  it("asks about the sender's own page, or the tab the popup names", async () => {
    const imageTabs = {
      isOn: vi.fn(async () => true),
      set: vi.fn(async () => {}),
      toggle: vi.fn(async () => {}),
    };
    start({ imageTabs });

    await expect(
      invoke(
        listener,
        { type: "GET_PAGE_IMAGES_AUTO" },
        { tab: { id: 7, url: "https://site.example.com/ch/2" }, frameId: 0 },
      ),
    ).resolves.toBe(true);
    expect(imageTabs.isOn).toHaveBeenCalledWith(7, "https://site.example.com/ch/2");

    await invoke(listener, { type: "GET_PAGE_IMAGES_AUTO", tabId: 9 }, {});
    expect(imageTabs.isOn).toHaveBeenLastCalledWith(9, undefined);

    await invoke(listener, { type: "SET_PAGE_IMAGES_AUTO", tabId: 9, enabled: true }, {});
    expect(imageTabs.set).toHaveBeenCalledWith(9, true);
    await invoke(
      listener,
      { type: "SET_PAGE_IMAGES_AUTO", enabled: false },
      { tab: { id: 7 }, frameId: 0 },
    );
    expect(imageTabs.set).toHaveBeenLastCalledWith(7, false);
  });
});
