// "Translate all images": reads every large image on the page, one at a time,
// nearest to the view first, and draws each translation over its image. A bar
// in the corner of the window holds the controls for all images.

import { DEFAULT_OCR_PROVIDER_ID } from "@/providers/catalog";
import { UNSUPPORTED_SCRIPT_ERROR } from "@/providers/ocr/types";
import { ocrProviderLabel, t, translationProviderLabel } from "@/shared/i18n";
import { base64ToBlob } from "@/shared/image";
import type {
  OcrSourceLanguagesResponse,
  PageImageResponse,
  TranslationProvidersResponse,
} from "@/shared/messages";
import { createRequestId } from "@/shared/request-id";
import { sendRequest } from "@/shared/runtime-messaging";
import {
  createSettingsRepository,
  getDefaultOverlayMode,
  getPageBarPosition,
  setPageBarPosition,
} from "@/shared/storage";
import type {
  CornerPosition,
  EncodedImage,
  LangCode,
  OverlayMode,
  PipelineResult,
  Rect,
  Viewport,
} from "@/shared/types";
import {
  createOcrSourceLanguagePicker,
  createTargetLanguagePicker,
  createTranslationProviderPicker,
} from "./content-control-pickers";
import type { ContentControls } from "./content-controls";
import {
  CLOSE_ICON,
  IMAGES_ICON,
  SETTINGS_ICON,
  TRANSLATE_ICON,
  WARNING_ICON,
  translationProviderIcon,
} from "./icons";
import {
  clipRect,
  cutOffPart,
  imageClippers,
  MIN_PICTURE_SIZE,
  pictureSize,
  renderedImageRect,
  type ImageClipper,
  type ImageElement,
} from "./image-rect";
import { isImageCovered } from "./image-picker";
import { imageRequestUrl, imageSource, type ImageSource } from "./image-source";
import { languageName } from "./language-picker";
import {
  isOverlayable,
  overlayDisplayText,
  overlayTargetLanguage,
} from "./overlay";
import { clamp, createOverlayRegion, type OverlayRegion } from "./overlay-region";
import { watchPageCanvases } from "./page-canvases";
import { imagesInReach, nextImageIndex } from "./page-image-queue";
import {
  createToolbarDragHandle,
  fromCornerPosition,
  toCornerPosition,
} from "./toolbar-drag";

export interface PageImagesOptions {
  /** The mounted UI root. */
  uiRoot: HTMLElement;
  /** The user closed the bar, so the tab stops translating images. */
  onTurnOff(): void;
  onClose(): void;
}

export interface PageImages {
  /** Retries failed images and picks up choices made elsewhere. */
  restart(): void;
  close(): void;
}

type Task = "recognize" | "translate";

interface Job {
  id: number;
  image: ImageElement;
  source: ImageSource;
  /** Work still to do. */
  task?: Task;
  /** Set while a request runs. */
  running?: { requestId: string; task: Task };
  /** The user asked for this image, so it goes before the rest. */
  priority: number;
  result?: PipelineResult;
  /** The OCR source language and model the image was read with. */
  sourceLang?: string;
  ocrProviderId?: string;
  /** The source language picked in the bar when the image was last read. */
  readWith?: string;
  /** A model picked from the error chip, used instead of the default. */
  ocrProviderOverride?: string;
  /** The image at its shown size, to color the cards. */
  snapshot?: EncodedImage;
  /** The target language and provider the translation was made with. */
  translatedWith?: string;
  error?: { message: string; name?: string };
  /** The error chip was dismissed. */
  errorDismissed: boolean;
  layer?: HTMLElement;
  region?: OverlayRegion;
  /** Page rect of the picture when the overlay was drawn. */
  rect?: Rect;
  /** The elements that cut off part of the image. Found again after the page
   * changes. */
  clippers?: ImageClipper[];
  /** The page paints over the image, such as a reader opened over it.
   * Unknown while the image is off screen. */
  covered?: boolean;
  /** The overlay must be drawn again. */
  stale: boolean;
  /** Counts draws, so a slow one can tell it was replaced. */
  draws: number;
  chip?: HTMLElement;
}

// Overlays this close to the view are kept drawn, so they are ready on scroll.
const DRAW_MARGIN_SCREENS = 1;
// Images read past the ones on screen. The rest wait for a scroll.
const READ_AHEAD_IMAGES = 20;
const SCAN_DELAY_MS = 300;
const EDGE = 8;

export function startPageImages(options: PageImagesOptions): PageImages {
  const settingsRepository = createSettingsRepository();
  const jobs = new Map<ImageElement, Job>();
  const events = new AbortController();
  const listen = { signal: events.signal } as const;
  let nextJobId = 1;
  let ready = false;
  let closed = false;
  let active: Job | undefined;
  let mode: OverlayMode = "translation";
  let targetLang: LangCode | undefined;
  let providerId = "";
  let frame = 0;
  let scanTimer: ReturnType<typeof setTimeout> | undefined;

  const pageControls: ContentControls = {
    targetLanguages: [],
    ocrSourceLanguages: [],
    currentOcrSourceLanguageId: "auto",
    ocrProviders: [],
    translationProviders: [],
    selectTargetLanguage: (lang) => void saveChoice({ targetLang: lang }),
    selectOcrSourceLanguage: (lang) => void saveChoice({ sourceLang: lang }),
    selectOcrProvider: () => {},
    selectTranslationProvider: (id) => void saveChoice({ providerId: id }),
  };

  const root = element("div", "ocr-translate-page-images");
  // Above every image layer: the bar.
  const controlsLayer = element(
    "div",
    "ocr-translate-overlay ocr-translate-page-images-controls",
  );
  root.append(controlsLayer);
  options.uiRoot.append(root);

  const bar = createPageBar();
  controlsLayer.append(bar.element);

  // Images can grow, shrink or move without the page scrolling.
  const resizeObserver = new ResizeObserver(() => schedule());
  const canvases = watchPageCanvases(isLargePicture, onCanvasChange, schedule);
  // Class and style changes can also open a reader or lightbox over images,
  // so they move nothing but are checked again.
  const mutationObserver = new MutationObserver((records) => {
    if (
      records.some(
        (record) =>
          record.type === "childList" ||
          record.attributeName === "src" ||
          record.attributeName === "srcset",
      )
    ) {
      scheduleScan();
    }
    schedule();
  });

  void start();

  async function start(): Promise<void> {
    const [overlayMode] = await Promise.all([
      getDefaultOverlayMode().catch(() => undefined),
      loadChoices(),
    ]);
    mode = overlayMode ?? mode;
    if (closed) {
      return;
    }
    ready = true;
    bar.renderPickers();
    mutationObserver.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "srcset", "class", "style", "hidden", "open"],
    });
    // Lazy images report in when they load; the event does not bubble.
    document.addEventListener("load", scheduleScan, { ...listen, capture: true });
    window.addEventListener("scroll", schedule, {
      ...listen,
      capture: true,
      passive: true,
    });
    window.addEventListener(
      "resize",
      () => {
        scheduleScan();
        schedule();
        bar.place();
      },
      listen,
    );
    document.addEventListener("keydown", onKeyDown, { ...listen, capture: true });
    document.addEventListener("keyup", onKeyUp, { ...listen, capture: true });
    // A Shift+click is not a lone Shift press.
    document.addEventListener(
      "pointerdown",
      () => {
        loneShiftDown = false;
      },
      { ...listen, capture: true },
    );
    scan();
  }

  // Settings

  // Loads the saved choices and the lists the bar picks from.
  async function loadChoices(): Promise<void> {
    try {
      await Promise.all([loadTranslationChoice(), loadOcrLanguages()]);
    } catch (error) {
      console.error("[Screen OCR Translator] Could not load settings", error);
    }
  }

  // Loads the choices again, after they were saved here or changed elsewhere,
  // and queues the images done with other ones.
  async function reloadChoices(): Promise<void> {
    await loadChoices();
    if (closed) {
      return;
    }
    bar.renderPickers();
    recognizeStaleJobs();
    translateStaleJobs();
    pump();
  }

  async function loadTranslationChoice(): Promise<void> {
    const [settings, languages, providers] = await Promise.all([
      settingsRepository.get(),
      sendRequest<LangCode[]>({ type: "GET_TARGET_LANGUAGES" }).catch(() => []),
      sendRequest<TranslationProvidersResponse>({
        type: "GET_TRANSLATION_PROVIDERS",
      }).catch(() => undefined),
    ]);
    targetLang = settings.translation.targetLang;
    providerId = settings.translation.providerId;
    pageControls.targetLanguages = Array.isArray(languages) ? languages : [];
    pageControls.translationProviders = (providers?.providers ?? []).map(
      ({ id }) => ({
        id,
        label: translationProviderLabel(id),
        icon: translationProviderIcon(id),
      }),
    );
    pageControls.currentTranslationProviderId = providerId;
  }

  // The languages the default OCR model reads, for the bar.
  async function loadOcrLanguages(): Promise<void> {
    const response = await sendRequest<OcrSourceLanguagesResponse>({
      type: "GET_OCR_SOURCE_LANGUAGES",
    });
    pageControls.ocrSourceLanguages = (response?.languages ?? []).map(({ id }) => ({
      id,
      label: id === "auto" ? t("commonAuto") : languageName(id),
    }));
    if (response?.currentId) {
      pageControls.currentOcrSourceLanguageId = response.currentId;
    }
  }

  const choiceKey = (): string => `${targetLang ?? ""}|${providerId}`;

  // The background may adjust the choice, such as a target the new provider
  // lacks, so the bar shows what was saved.
  async function saveChoice(choice: {
    sourceLang?: LangCode | "auto";
    targetLang?: LangCode;
    providerId?: string;
  }): Promise<void> {
    await sendRequest({ type: "SAVE_TRANSLATION_CHOICE", ...choice }).catch(
      (error: unknown) => {
        console.error("[Screen OCR Translator] Could not save the choice", error);
      },
    );
    await reloadChoices();
  }

  // Queue a new reading for every image read with another source language.
  // One still being read with it is stopped.
  function recognizeStaleJobs(): void {
    for (const job of jobs.values()) {
      if (
        job.readWith !== undefined &&
        job.readWith !== pageControls.currentOcrSourceLanguageId
      ) {
        cancel(job);
        job.task = "recognize";
      }
    }
  }

  // Queue a new translation for every image translated with another choice.
  function translateStaleJobs(): void {
    for (const job of jobs.values()) {
      if (
        !job.task &&
        job.result?.ocr.text.trim() &&
        job.translatedWith !== undefined &&
        job.translatedWith !== choiceKey()
      ) {
        job.task = "translate";
      }
    }
  }

  // Finding images

  function scheduleScan(): void {
    if (closed || scanTimer) {
      return;
    }
    scanTimer = setTimeout(() => {
      scanTimer = undefined;
      scan();
    }, SCAN_DELAY_MS);
  }

  function scan(): void {
    if (closed || !ready) {
      return;
    }
    for (const job of [...jobs.values()]) {
      // The page changed, so other elements may cut the image off now.
      job.clippers = undefined;
      // An image that shows another picture now is found again below, as a
      // new one, once that picture has loaded.
      const source = imageSource(job.image);
      if (!job.image.isConnected || (source && source !== job.source)) {
        removeJob(job);
      }
    }
    for (const image of Array.from(document.images)) {
      if (!jobs.has(image) && isLargePicture(image)) {
        addJob(image);
      }
    }
    canvases.scan();
    bar.render();
    pump();
  }

  function onCanvasChange(canvas: HTMLCanvasElement, ready: boolean): void {
    const previous = jobs.get(canvas);
    if (previous) {
      removeJob(previous);
    }
    if (ready) {
      addJob(canvas);
    }
    bar.render();
    schedule();
  }

  function addJob(image: ImageElement): void {
    jobs.set(image, {
      id: nextJobId++,
      image,
      source: imageSource(image),
      task: "recognize",
      priority: 0,
      errorDismissed: false,
      stale: false,
      draws: 0,
    });
    resizeObserver.observe(image);
  }

  function removeJob(job: Job): void {
    cancel(job);
    clearView(job);
    resizeObserver.unobserve(job.image);
    jobs.delete(job.image);
  }

  // Reading images

  function pump(): void {
    if (closed || !ready || active) {
      bar.render();
      return;
    }
    const view = viewSize();
    const shown = [...jobs.values()].flatMap((job) => {
      if (job.image instanceof HTMLCanvasElement && !canvases.isNearby(job.image)) {
        return [];
      }
      const rect = renderedImageRect(job.image);
      // An image under a reader or lightbox waits until it is uncovered.
      return rect && !(job.task && checkCovered(job, rect))
        ? [{ job, rect, priority: job.priority, order: job.id }]
        : [];
    });
    const reach = imagesInReach(shown, view, READ_AHEAD_IMAGES);
    const waiting = shown.filter(({ job }, index) => job.task && reach.has(index));
    const next = waiting[nextImageIndex(waiting, view)]?.job;
    if (next) {
      active = next;
      void run(next).finally(() => {
        if (active === next) {
          active = undefined;
        }
        pump();
      });
    }
    bar.render();
  }

  async function run(job: Job): Promise<void> {
    const task = job.task;
    if (!task) {
      return;
    }
    const requestId = createRequestId();
    job.task = undefined;
    job.priority = 0;
    job.running = { requestId, task };
    const choice = choiceKey();
    const current = (): boolean => job.running?.requestId === requestId;
    showLoading(job);
    bar.render();

    try {
      if (task === "recognize") {
        const rect = renderedImageRect(job.image);
        const imageUrl = await imageRequestUrl(job.source);
        if (!current()) {
          return;
        }
        job.readWith = pageControls.currentOcrSourceLanguageId;
        const response = await sendRequest<PageImageResponse>({
          type: "PAGE_IMAGE_REQUEST",
          requestId,
          imageUrl,
          displaySize: {
            width: Math.max(1, Math.round(rect?.width ?? job.image.width)),
            height: Math.max(1, Math.round(rect?.height ?? job.image.height)),
          },
          sourceLang: job.readWith,
          ocrProviderId: job.ocrProviderOverride,
        });
        if (!current()) {
          return;
        }
        job.result = response.result;
        job.sourceLang = response.sourceLang;
        job.ocrProviderId = response.ocrProviderId;
        job.snapshot = response.snapshot;
      } else {
        const previous = job.result;
        if (!previous) {
          return;
        }
        const result = await sendRequest<PipelineResult>({
          type: "PAGE_IMAGE_TRANSLATE_REQUEST",
          requestId,
          text: previous.ocr.text,
          sourceLang: job.sourceLang ?? "auto",
          ocrProviderId: job.ocrProviderId,
        });
        if (!current()) {
          return;
        }
        // The text comes back alone; the boxes stay those of the image.
        job.result = { ...result, ocr: { ...previous.ocr, ...result.ocr } };
      }
      job.error = undefined;
      job.translatedWith = choice;
      // The target or provider changed while this ran.
      if (choice !== choiceKey() && job.result?.ocr.text.trim()) {
        job.task ??= "translate";
      }
    } catch (error) {
      if (!current() || isAbortError(error)) {
        return;
      }
      job.error = {
        message: error instanceof Error ? error.message : String(error),
        name: error instanceof Error ? error.name : undefined,
      };
      job.errorDismissed = false;
    } finally {
      if (current()) {
        job.running = undefined;
        job.stale = true;
        draw(job);
      }
    }
  }

  // Stops the job's request. Its work goes back in the queue.
  function cancel(job: Job): void {
    const running = job.running;
    if (!running) {
      return;
    }
    job.running = undefined;
    job.task ??= running.task;
    void sendRequest({ type: "CANCEL_REQUEST", requestId: running.requestId }).catch(
      () => {},
    );
  }

  function recognizeAgain(job: Job, ocrProviderOverride?: string): void {
    cancel(job);
    job.ocrProviderOverride = ocrProviderOverride ?? job.ocrProviderOverride;
    job.task = "recognize";
    job.priority = 1;
    pump();
  }

  function translateAgain(job: Job): void {
    if (!job.result?.ocr.text.trim()) {
      return;
    }
    cancel(job);
    job.task = "translate";
    job.priority = 1;
    pump();
  }

  // The user corrected the recognized text in a popover.
  function correctText(job: Job, text: string): void {
    if (!job.result) {
      return;
    }
    cancel(job);
    job.result = { ...job.result, ocr: { ...job.result.ocr, text } };
    job.task = "translate";
    job.priority = 1;
    pump();
  }

  // Drawing

  function draw(job: Job): void {
    if (closed) {
      return;
    }
    removeChip(job);
    if (job.running) {
      showLoading(job);
      return;
    }
    if (job.error) {
      job.region?.clear();
      job.rect = undefined;
      if (!job.errorDismissed) {
        showError(job);
      }
      schedule();
      return;
    }
    const result = job.result;
    if (!result || !isOverlayable(result)) {
      // No text in this image.
      clearView(job);
      return;
    }
    if (result.translationStatus.state === "failed") {
      showError(job);
    }
    job.stale = true;
    schedule();
  }

  async function drawRegion(job: Job): Promise<void> {
    const result = job.result;
    const displayText = result && overlayDisplayText(result);
    if (!result || displayText === undefined) {
      return;
    }
    job.stale = false;
    const draws = ++job.draws;
    const colors = job.snapshot
      ? await snapshotCanvas(job.snapshot).catch(() => undefined)
      : undefined;
    const rect = renderedImageRect(job.image);
    if (
      closed ||
      draws !== job.draws ||
      job.result !== result ||
      job.running ||
      !rect
    ) {
      return;
    }
    const layer = ensureLayer(job);
    layer.hidden = job.covered === true;
    job.region ??= createOverlayRegion({
      speechOwner: `page-image-${job.id}`,
      popoverId: `ocr-translate-page-image-popover-${job.id}`,
      canEdit: () => Boolean(job.result && overlayTargetLanguage(job.result)),
      onCorrect: (text) => correctText(job, text),
    });
    const pageRect = toPageRect(rect);
    const fallbackSource =
      job.sourceLang && job.sourceLang !== "auto" ? job.sourceLang : undefined;
    job.region.render(
      layer,
      {
        result,
        displayText,
        rect: pageRect,
        sourceLang:
          result.translation?.sourceLang ??
          result.ocr.lang ??
          result.translationStatus.sourceLang ??
          fallbackSource,
        targetLang: overlayTargetLanguage(result),
      },
      mode,
      colors,
    );
    job.rect = pageRect;
    job.region.setClip(regionClip(rect, visibleRect(job, rect)));
    // Keep chips above the cards.
    if (job.chip) {
      layer.append(job.chip);
    }
    bar.render();
  }

  function ensureLayer(job: Job): HTMLElement {
    if (!job.layer) {
      job.layer = element("div", "ocr-translate-overlay ocr-translate-page-image");
      root.insertBefore(job.layer, controlsLayer);
    }
    return job.layer;
  }

  function clearView(job: Job): void {
    job.draws += 1;
    job.region?.clear();
    job.region = undefined;
    removeChip(job);
    job.layer?.remove();
    job.layer = undefined;
    job.rect = undefined;
    job.stale = false;
  }

  // Only a small spinner, so it does not draw the eye from the page. The bar
  // reports the progress to screen readers.
  function showLoading(job: Job): void {
    if (job.chip?.classList.contains("is-loading")) {
      return;
    }
    removeChip(job);
    const chip = element(
      "div",
      "ocr-translate-overlay-status is-loading ocr-translate-page-image-status",
    );
    chip.setAttribute("aria-hidden", "true");
    chip.append(element("div", "ocr-translate-overlay-spinner"));
    mountChip(job, chip);
  }

  function showError(job: Job): void {
    const translationFailed =
      !job.error && job.result?.translationStatus.state === "failed";
    const message = job.error
      ? job.error.message
      : (job.result?.translationStatus.reason ?? t("commonTranslationFailed"));
    const chip = element(
      "div",
      "ocr-translate-overlay-status is-error ocr-translate-page-image-status",
    );
    const icon = element("span", "ocr-translate-overlay-status-warning");
    icon.innerHTML = WARNING_ICON;
    const label = element("p", "ocr-translate-overlay-status-label");
    label.textContent = message;
    chip.append(icon, label);

    const unsupportedScript = job.error?.name === UNSUPPORTED_SCRIPT_ERROR;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "ocr-translate-overlay-retry";
    retry.textContent = unsupportedScript
      ? t("panelRecognizeWithModel", ocrProviderLabel(DEFAULT_OCR_PROVIDER_ID))
      : t("commonRetry");
    retry.addEventListener("click", () => {
      if (translationFailed) {
        translateAgain(job);
      } else {
        recognizeAgain(
          job,
          unsupportedScript ? DEFAULT_OCR_PROVIDER_ID : undefined,
        );
      }
    });
    chip.append(retry);
    if (translationFailed) {
      chip.append(
        iconButton(SETTINGS_ICON, t("commonSettings"), () => {
          void sendRequest({ type: "OPEN_OPTIONS", section: "translation" });
        }),
      );
    }
    chip.append(
      iconButton(CLOSE_ICON, t("commonDismiss"), () => {
        job.errorDismissed = true;
        removeChip(job);
        if (!job.region?.rect) {
          clearView(job);
        }
      }),
    );
    mountChip(job, chip);
  }

  function mountChip(job: Job, chip: HTMLElement): void {
    job.chip = chip;
    const layer = ensureLayer(job);
    layer.append(chip);
    schedule();
  }

  function removeChip(job: Job): void {
    job.chip?.remove();
    job.chip = undefined;
  }

  // Following the page

  function schedule(): void {
    if (!closed) {
      frame ||= requestAnimationFrame(update);
    }
  }

  // Measure every image first, then move things, so the page lays out once.
  function update(): void {
    frame = 0;
    const view = viewSize();
    const margin = view.height * DRAW_MARGIN_SCREENS;
    const measured = [...jobs.values()]
      .filter((job) => job.layer || job.stale)
      .map((job) => {
        const rect = renderedImageRect(job.image);
        const visible = rect && visibleRect(job, rect);
        return { job, rect, visible, covered: rect && checkCovered(job, rect, visible) };
      });

    for (const { job, rect, visible, covered } of measured) {
      // An image the page hides completely, such as one scrolled out of a row
      // of images, shows nothing.
      const near =
        visible !== undefined &&
        visible.y + visible.height > -margin &&
        visible.y < view.height + margin &&
        visible.x + visible.width > 0 &&
        visible.x < view.width;
      // Cards over an image under a reader or lightbox would show through it.
      if (job.layer) {
        job.layer.hidden = !near || covered === true;
      }
      if (!rect || !visible || !near || covered) {
        continue;
      }
      const pageRect = toPageRect(rect);
      if (job.region && job.rect) {
        if (
          Math.abs(pageRect.width - job.rect.width) > 0.5 ||
          Math.abs(pageRect.height - job.rect.height) > 0.5
        ) {
          job.stale = true;
        } else if (pageRect.x !== job.rect.x || pageRect.y !== job.rect.y) {
          // Moved inside a scrolled box, or the page above it changed.
          job.region.moveBy(pageRect.x - job.rect.x, pageRect.y - job.rect.y);
          job.rect = pageRect;
        }
      }
      if (job.stale && !job.running && job.result && !job.error) {
        void drawRegion(job);
      } else if (job.region) {
        job.region.setClip(regionClip(rect, visible));
        job.region.reposition();
      }
      if (job.chip) {
        positionChip(job.chip, visible, view);
      }
    }
    // A scroll can bring waiting images within reach.
    const waiting = [...jobs.values()].some((job) => job.task);
    if (!active && waiting) {
      pump();
    }
  }

  function positionChip(
    chip: HTMLElement,
    rect: Rect,
    view: { width: number; height: number },
  ): void {
    chip.style.maxWidth = `${Math.max(120, rect.width - EDGE * 2)}px`;
    const height = chip.offsetHeight;
    const width = chip.offsetWidth;
    chip.style.left = `${clamp(rect.x + EDGE, EDGE, view.width - width - EDGE)}px`;
    chip.style.top = `${clamp(
      rect.y + EDGE,
      Math.min(EDGE, rect.y + rect.height - height - EDGE),
      rect.y + rect.height - height - EDGE,
    )}px`;
  }

  // Whether the page paints over the image. Off screen this can't be told,
  // so the image is treated as uncovered.
  function checkCovered(
    job: Job,
    rect: Rect,
    visible = visibleRect(job, rect),
  ): boolean {
    job.covered = visible && isImageCovered(job.image, visible, uiHost());
    return job.covered === true;
  }

  // The extension's own UI, which hit testing skips.
  function uiHost(): Element | undefined {
    const uiRoot = options.uiRoot.getRootNode();
    return uiRoot instanceof ShadowRoot ? uiRoot.host : undefined;
  }

  // The part of the image's picture the page shows, in viewport coordinates.
  function visibleRect(
    job: Job,
    rect = renderedImageRect(job.image),
  ): Rect | undefined {
    job.clippers ??= imageClippers(job.image);
    return rect && clipRect(rect, job.clippers);
  }

  // Keys

  let loneShiftDown = false;

  function onKeyDown(event: KeyboardEvent): void {
    if (event.key !== "Shift") {
      loneShiftDown = false;
    } else if (!event.repeat) {
      loneShiftDown = !event.ctrlKey && !event.altKey && !event.metaKey;
    }
    // During text composition, Escape belongs to the input method.
    if (event.key !== "Escape" || event.isComposing) {
      return;
    }
    for (const job of jobs.values()) {
      if (job.region?.dismissPopover()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }
  }

  function onKeyUp(event: KeyboardEvent): void {
    if (event.key !== "Shift" || !loneShiftDown) {
      return;
    }
    loneShiftDown = false;
    if (!isEditableTarget(event.composedPath()[0]) && hasTranslations()) {
      toggleMode();
    }
  }

  function toggleMode(): void {
    mode = mode === "translation" ? "original" : "translation";
    for (const job of jobs.values()) {
      job.region?.setMode(mode);
    }
    bar.render();
  }

  function hasTranslations(): boolean {
    return [...jobs.values()].some((job) => job.region?.hasTranslation);
  }

  // The bar for all images

  function createPageBar(): {
    element: HTMLElement;
    render(): void;
    renderPickers(): void;
    place(): void;
  } {
    const barElement = element(
      "div",
      "ocr-translate-overlay-toolbar ocr-translate-page-bar",
    );
    barElement.setAttribute("role", "toolbar");
    barElement.setAttribute("aria-label", t("popupTranslateAllImages"));

    // Where the user dragged the bar, saved for every site. Until there is one,
    // the style sheet keeps the bar in the bottom-right corner.
    let position: CornerPosition | undefined;
    const barSize = (): Viewport => ({
      width: barElement.offsetWidth,
      height: barElement.offsetHeight,
    });
    // Keeps the bar by its corner and on screen as the window or the bar
    // changes size.
    const place = (): void => {
      if (!position) {
        return;
      }
      const { x, y } = fromCornerPosition(position, barSize(), viewSize(), EDGE);
      barElement.style.left = `${x}px`;
      barElement.style.top = `${y}px`;
      barElement.style.right = "auto";
      barElement.style.bottom = "auto";
    };
    const dragHandle = createToolbarDragHandle(
      barElement,
      (x, y) => {
        position = toCornerPosition({ x, y, ...barSize() }, viewSize());
        place();
      },
      () => {
        if (position) {
          void setPageBarPosition(position).catch(() => {});
        }
      },
    );
    // Hidden until its saved place is known, so it does not jump there.
    barElement.style.visibility = "hidden";
    void getPageBarPosition().then((saved) => {
      position ??= saved;
      place();
      barElement.style.visibility = "";
    });

    // A spinner or an images icon, and a short count such as "4/12". The full
    // sentence is the tooltip, and screen readers read it instead.
    const status = element("div", "ocr-translate-page-bar-status");
    const spinner = element("div", "ocr-translate-overlay-spinner");
    const icon = element("span", "ocr-translate-page-bar-icon");
    icon.innerHTML = IMAGES_ICON;
    const count = element("span", "ocr-translate-page-bar-count");
    count.setAttribute("aria-hidden", "true");
    const label = element("span", "ocr-translate-overlay-sr-only");
    label.setAttribute("role", "status");
    status.append(spinner, icon, count, label);

    const pickers = element("span", "ocr-translate-page-bar-pickers");
    let pickerDisposers: Array<() => void> = [];

    const modeButton = iconButton(TRANSLATE_ICON, "", toggleMode);
    modeButton.classList.add("ocr-translate-overlay-mode-button");
    modeButton.setAttribute("aria-keyshortcuts", "Shift");

    const closeButton = iconButton(CLOSE_ICON, t("pageImagesClose"), () => {
      options.onTurnOff();
      close();
    });
    closeButton.classList.add("ocr-translate-overlay-close");

    barElement.append(
      dragHandle,
      status,
      pickers,
      modeButton,
      divider(),
      closeButton,
    );

    const renderPickers = (): void => {
      for (const dispose of pickerDisposers) {
        dispose();
      }
      pickerDisposers = [];
      pickers.replaceChildren();
      const source = createOcrSourceLanguagePicker(pageControls, {
        position: "auto",
        compact: true,
      });
      const target = createTargetLanguagePicker({
        controls: pageControls,
        target: targetLang,
        position: "auto",
        compact: true,
        onSelect: () => {},
      });
      const provider = createTranslationProviderPicker(pageControls, {
        overlay: true,
      });
      for (const picker of [source, target, provider]) {
        if (!picker) {
          continue;
        }
        // "Source → target", as in the single-image toolbar.
        if (picker === target && source) {
          pickers.append(directionArrow());
        }
        pickers.append(picker.element);
        pickerDisposers.push(picker.dispose);
      }
      place();
    };

    const render = (): void => {
      // Images under a reader or lightbox are left out until they are read.
      const shown = [...jobs.values()].filter((job) => !(job.task && job.covered));
      const busy = shown.some((job) => job.task || job.running);
      const finished = shown.filter(
        (job) => !job.task && !job.running && (job.result || job.error),
      ).length;
      const translated = shown.filter(
        (job) => !job.task && !job.running && job.result && !job.error,
      ).length;
      const total = String(shown.length);
      const done = String(busy ? finished : translated);
      const text = !ready
        ? t("pageImagesLooking")
        : shown.length === 0
          ? t("pageImagesNone")
          : busy
            ? t("pageImagesProgress", [done, total])
            : t("pageImagesDone", [done, total]);
      label.textContent = text;
      status.title = text;
      // With no images there is no count, so the bar says so in words.
      count.textContent = !ready
        ? ""
        : shown.length === 0
          ? text
          : `${done}/${total}`;
      // Images waiting for a scroll keep the count, but nothing spins.
      spinner.hidden = ready && !shown.some((job) => job.running);
      icon.hidden = !spinner.hidden;

      const showingTranslation = mode === "translation";
      const modeLabel = t(
        showingTranslation ? "overlayHideTranslation" : "overlayShowTranslation",
      );
      modeButton.disabled = !hasTranslations();
      modeButton.setAttribute("aria-pressed", String(showingTranslation));
      modeButton.setAttribute("aria-label", modeLabel);
      modeButton.title = `${modeLabel} (Shift)`;
      place();
    };

    renderPickers();
    render();
    return { element: barElement, render, renderPickers, place };
  }

  // Session

  function close(): void {
    if (closed) {
      return;
    }
    closed = true;
    cancelAnimationFrame(frame);
    clearTimeout(scanTimer);
    events.abort();
    mutationObserver.disconnect();
    resizeObserver.disconnect();
    canvases.close();
    for (const job of jobs.values()) {
      cancel(job);
      job.region?.clear();
    }
    jobs.clear();
    root.remove();
    options.onClose();
  }

  return {
    restart() {
      if (closed) {
        return;
      }
      for (const job of jobs.values()) {
        const translationFailed =
          job.result?.translationStatus.state === "failed";
        if ((job.error || translationFailed) && !job.running) {
          job.task ??= job.result ? "translate" : "recognize";
        }
      }
      // The popup or another view may have changed the choices.
      void reloadChoices().then(scan);
    },
    close,
  };
}

// A small picture stretched over a large box is often a placeholder.
// Blurred copies behind the sharp picture are backdrops.
function isLargePicture(image: ImageElement): boolean {
  const size = pictureSize(image);
  if (
    (image instanceof HTMLImageElement && (!image.complete || !imageSource(image))) ||
    size.width < MIN_PICTURE_SIZE ||
    size.height < MIN_PICTURE_SIZE ||
    isBlurred(image)
  ) {
    return false;
  }
  const picture = renderedImageRect(image);
  const rect =
    picture && clipRect(picture, [{ element: image, x: true, y: true }]);
  return (
    rect !== undefined &&
    rect.width >= MIN_PICTURE_SIZE &&
    rect.height >= MIN_PICTURE_SIZE
  );
}

// A CSS blur on the image itself. blur(0px) leaves it sharp.
function isBlurred(image: ImageElement): boolean {
  const radius = /blur\(\s*([\d.]+)/.exec(getComputedStyle(image).filter)?.[1];
  return radius !== undefined && parseFloat(radius) > 0;
}

function viewSize(): { width: number; height: number } {
  return { width: window.innerWidth, height: window.innerHeight };
}

// The page rect to clip an image's cards to, when the page cuts the picture
// off. Undefined when it shows all of it.
function regionClip(rect: Rect, visible: Rect | undefined): Rect | undefined {
  const cut = cutOffPart(rect, visible);
  return cut && toPageRect(cut);
}

function toPageRect(rect: Rect): Rect {
  return { ...rect, x: rect.x + window.scrollX, y: rect.y + window.scrollY };
}

async function snapshotCanvas(encoded: EncodedImage): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(base64ToBlob(encoded.data, encoded.mediaType));
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
    return canvas;
  } finally {
    bitmap.close();
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isEditableTarget(target: EventTarget | undefined): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement)
  );
}

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
): HTMLElementTagNameMap[K] {
  const created = document.createElement(tag);
  created.className = className;
  return created;
}

function directionArrow(): HTMLElement {
  const arrow = element("span", "ocr-translate-overlay-direction");
  arrow.setAttribute("aria-hidden", "true");
  arrow.textContent = "→";
  return arrow;
}

function divider(): HTMLElement {
  const line = element("span", "ocr-translate-overlay-divider");
  line.setAttribute("aria-hidden", "true");
  return line;
}

function iconButton(
  icon: string,
  label: string,
  onClick: () => void,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ocr-translate-overlay-icon-button";
  if (label) {
    button.setAttribute("aria-label", label);
    button.title = label;
  }
  button.innerHTML = icon;
  button.addEventListener("click", onClick);
  return button;
}
