import { sendRequest } from "../../shared/runtime-messaging";
import type {
  LangCode,
  OverlayMode,
  PipelineResult,
  PipelineStatus,
  Rect,
} from "@/shared/types";
import { t } from "@/shared/i18n";
import { setDefaultOverlayMode } from "@/shared/storage";
import {
  CLOSE_ICON,
  COPY_ICON,
  DRAG_HANDLE_ICON,
  OVERLAY_ICON,
  PANEL_ICON,
  RECOGNIZE_TEXT_ICON,
  RETRANSLATE_ICON,
  SELECT_REGION_ICON,
  SETTINGS_ICON,
  SPEAK_ICON,
  TRANSLATE_ICON,
  WARNING_ICON,
} from "./icons";
import {
  createActionMenu,
  type ActionMenu,
  type ActionMenuChoiceGroup,
  type ActionMenuItem,
} from "./action-menu";
import {
  createOcrSourceLanguagePicker,
  createTargetLanguagePicker,
  createTranslationProviderPicker,
  type ContentControlPicker,
} from "./content-control-pickers";
import {
  pipelineStatusMessage,
  pipelineStatusProgress,
  pipelineStatusShowsSpinner,
} from "./pipeline-status";
import { isSpeaking, stopSpeaking } from "./tts";
import type { ContentControls } from "./content-controls";
import { intersectRect } from "./overlay-layout";
import {
  clamp,
  clipShape,
  createOverlayRegion,
  pageToViewportRect,
  positionRectElement,
  type OverlayRegionContent,
} from "./overlay-region";

export interface OverlayConfig {
  controls: ContentControls;
  onClose(): void;
  onShowPanel(): void;
  onNewSelection(): void;
  onTranslateRequest(text: string, targetLang: LangCode | undefined): void;
}
const OVERLAY_SPEECH_OWNER = "overlay";

let uiRoot: HTMLElement | undefined;
let container: HTMLElement | undefined;
let toolbar: HTMLElement | undefined;
let toolbarPosition: { x: number; y: number } | undefined;
let modeButton: HTMLButtonElement | undefined;
// The boxes over the region and their popover.
const region = createOverlayRegion({
  speechOwner: OVERLAY_SPEECH_OWNER,
  canEdit: () => Boolean(config && currentTargetLang),
  onCorrect: (text) => config?.onTranslateRequest(text, currentTargetLang),
  onEditingChange: (editing) => {
    if (modeButton) {
      modeButton.disabled = editing || !hasTranslationText;
    }
    updateModeButton();
  },
});
let regionBackdrop: HTMLElement | undefined;
let regionFrame: HTMLElement | undefined;
// The captured pixels, painted under the boxes so the overlay keeps sitting on
// the image it was built from. Without it the boxes are left over whatever the
// page paints next, which for animated content is something else entirely.
let regionSnapshot: HTMLCanvasElement | undefined;
let currentSnapshot: ImageBitmap | undefined;
// The loading spinner shown over the region while OCR/translation runs, and a
// patcher for its label and progress bar, kept so repeated status updates don't
// restart the spinner animation.
let statusChip: HTMLElement | undefined;
let updateLoadingChip: ((status: PipelineStatus) => void) | undefined;
let currentTranslationError:
  | {
      message: string;
      onRetry?: () => void;
    }
  | undefined;

let currentRect: Rect | undefined;
// The part of the region the page shows, when it cuts an image off. Kept
// across captures until set again, like the snapshot.
let currentClip: Rect | undefined;
// Which view the boxes show when there is a translation. "translation" paints
// the translated text over the image, the way a dub replaces the original;
// "original" leaves the image alone behind transparent frames, and the text is
// read from the popover and selected off the picture itself.
let selectedMode: OverlayMode = "translation";
// The saved view that new overlays start in, shown in the toolbar menu.
let defaultMode: OverlayMode = "translation";
let hasTranslationText = false;
let currentOriginalText = "";
let currentDisplayText = "";
let currentSourceLang: LangCode | undefined;
let currentTargetLang: LangCode | undefined;
let config: OverlayConfig | undefined;

let keydownHandler: ((event: KeyboardEvent) => void) | undefined;
let keyupHandler: ((event: KeyboardEvent) => void) | undefined;
let pointerdownHandler: (() => void) | undefined;
// Shift toggles the view on release, but only when pressed on its own
let loneShiftDown = false;
let resizeHandler: (() => void) | undefined;
let scrollHandler: (() => void) | undefined;
let controlDisposers: Array<() => void> = [];
let anchor:
  | {
      element: Element;
      x: number;
      y: number;
    }
  | undefined;

export function setOverlayUiRoot(root: HTMLElement): void {
  uiRoot = root;
}

/** Freeze the region on the pixels the capture was recognized from, so a page
 * that repaints underneath (an animated banner, a carousel, a video) cannot
 * leave the boxes over unrelated content. Applies to whatever is on screen and
 * to every later render, until cleared with undefined. The caller owns the
 * bitmap and must clear it here before closing it. */
export function setOverlaySnapshot(snapshot: ImageBitmap | undefined): void {
  currentSnapshot = snapshot;
  refreshRegionSnapshot();
  region.updateColors(regionSnapshot);
}

/** The page rect of the part of the region the page shows, when it cuts off
 * the image the region is over. The overlay shows nothing outside it. */
export function setOverlayClip(clip: Rect | undefined): void {
  currentClip = clip;
  region.setClip(clip);
}

export function resetOverlayMode(initialMode: OverlayMode): void {
  selectedMode = initialMode;
  defaultMode = initialMode;
}

export function configureOverlay(nextConfig: OverlayConfig): void {
  config = nextConfig;
}

/** The text used to build the overlay. Failed translations fall back to the
 * recognized text so the source boxes and toolbar remain available. */
export function overlayDisplayText(result: PipelineResult): string | undefined {
  if (result.translation) {
    return result.translation.text;
  }
  if (
    result.translationStatus.state === "same_language" ||
    result.translationStatus.state === "failed"
  ) {
    return result.ocr.text;
  }
  return undefined;
}

/** Whether a result can be drawn as an overlay: it has display text, detected
 * blocks, and the recognized image size to map them with. */
export function isOverlayable(result: PipelineResult): boolean {
  return Boolean(
    overlayDisplayText(result) !== undefined &&
      result.ocr.blocks &&
      result.ocr.blocks.length > 0 &&
      result.ocr.imageWidth &&
      result.ocr.imageHeight,
  );
}

export function overlayTargetLanguage(
  result: PipelineResult,
): LangCode | undefined {
  return (
    result.translation?.targetLang ??
    result.translationStatus.targetLang
  );
}

export function showOverlay(args: {
  result: PipelineResult;
  rect: Rect;
  onRetryTranslation?: () => void;
}): void {
  const { result, rect } = args;
  const displayText = overlayDisplayText(result);
  if (displayText === undefined || !result.ocr.blocks) {
    return;
  }
  if (isSpeaking(OVERLAY_SPEECH_OWNER)) {
    stopSpeaking();
  }

  currentRect = rect;
  hasTranslationText = Boolean(result.translation?.text);
  currentOriginalText = result.ocr.text;
  currentDisplayText = displayText;
  const sourceLanguageId = config?.controls.currentOcrSourceLanguageId;
  currentSourceLang =
    result.translation?.sourceLang ??
    result.ocr.lang ??
    result.translationStatus.sourceLang ??
    (sourceLanguageId !== "auto" ? sourceLanguageId : undefined);
  currentTargetLang = overlayTargetLanguage(result);
  currentTranslationError =
    result.translationStatus.state === "failed"
      ? {
          message:
            result.translationStatus.reason ?? t("commonTranslationFailed"),
          onRetry: args.onRetryTranslation,
        }
      : undefined;
  captureAnchor();
  render({
    result,
    displayText,
    rect,
    sourceLang: currentSourceLang,
    targetLang: currentTargetLang,
  });
}

export function showOverlayLoading(
  rect: Rect,
  status: PipelineStatus = { stage: "recognizing" },
): void {
  currentRect = rect;

  if (container && updateLoadingChip) {
    updateLoadingChip(status);
    reposition();
    return;
  }

  captureAnchor();
  renderLoading(status);
}

export function showOverlayError(args: {
  rect: Rect;
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
  onOpenSettings?: () => void;
  showSourceLanguageToolbar?: boolean;
}): void {
  currentRect = args.rect;
  captureAnchor();
  // Unlike the loading chip, there's nothing to patch in place; drop the stale
  // patcher so a later showOverlayLoading rebuilds instead of patching it.
  updateLoadingChip = undefined;
  mountChip(
    createErrorChip({
      ...args,
      onOpenSettings: args.showSourceLanguageToolbar
        ? undefined
        : args.onOpenSettings,
      showClose: !args.showSourceLanguageToolbar,
    }),
    args.showSourceLanguageToolbar,
  );
}

export function closeOverlay(options: { notify?: boolean } = {}): void {
  if (isSpeaking(OVERLAY_SPEECH_OWNER)) {
    stopSpeaking();
  }
  if (!container) {
    return;
  }
  const closingContainer = container;
  const closingToolbar = toolbar;
  if (keydownHandler) {
    document.removeEventListener("keydown", keydownHandler, true);
    keydownHandler = undefined;
  }
  if (keyupHandler) {
    document.removeEventListener("keyup", keyupHandler, true);
    keyupHandler = undefined;
  }
  if (pointerdownHandler) {
    document.removeEventListener("pointerdown", pointerdownHandler, true);
    pointerdownHandler = undefined;
  }
  loneShiftDown = false;
  if (resizeHandler) {
    window.removeEventListener("resize", resizeHandler);
    resizeHandler = undefined;
  }
  if (scrollHandler) {
    window.removeEventListener("scroll", scrollHandler);
    scrollHandler = undefined;
  }
  clearOutsideClickHandlers();
  container = undefined;
  toolbar = undefined;
  modeButton = undefined;
  toolbarPosition = undefined;
  region.clear();
  regionBackdrop = undefined;
  regionFrame = undefined;
  regionSnapshot = undefined;
  statusChip = undefined;
  updateLoadingChip = undefined;
  currentRect = undefined;
  hasTranslationText = false;
  currentOriginalText = "";
  currentDisplayText = "";
  currentSourceLang = undefined;
  currentTargetLang = undefined;
  currentTranslationError = undefined;
  anchor = undefined;
  if (options.notify !== false) {
    config?.onClose();
  }

  if (!closingToolbar) {
    closingContainer.remove();
    return;
  }

  closingContainer.replaceChildren(closingToolbar);
  closingToolbar.classList.add("is-closing");
  const animations = closingToolbar.getAnimations();
  if (animations.length === 0) {
    closingContainer.remove();
    return;
  }
  const remove = (): void => closingContainer.remove();
  void Promise.all(animations.map((animation) => animation.finished)).then(
    remove,
    remove,
  );
}

function render(content: OverlayRegionContent): void {
  // Rebuild from scratch so a re-translate clears the busy state cleanly.
  clearOutsideClickHandlers();
  if (container) {
    container.remove();
  }

  container = document.createElement("div");
  container.className = "ocr-translate-overlay";

  // A settled result replaces any loading spinner. The popover is a child of the
  // old container, so it goes too; it's recreated when next opened.
  statusChip = undefined;
  updateLoadingChip = undefined;
  region.clear();

  renderRegionLayers();
  toolbar = createToolbar();
  container.append(toolbar);
  if (currentTranslationError) {
    statusChip = createErrorChip({
      ...currentTranslationError,
      onOpenSettings: openTranslationSettings,
      onDismiss: dismissTranslationError,
    });
    statusChip.classList.add("is-result-error");
    container.append(statusChip);
  }

  (uiRoot ?? document.documentElement).append(container);
  region.render(container, content, selectedMode, regionSnapshot);
  // The mode button was made before the region knew its view.
  updateModeButton();
  positionToolbar();
  if (statusChip) {
    positionChip(statusChip);
  }
  ensureGlobalHandlers();
}

function renderLoading(status: PipelineStatus): void {
  mountChip(createLoadingChip(status));
}

function mountChip(chip: HTMLElement, showSourceLanguageToolbar = false): void {
  if (isSpeaking(OVERLAY_SPEECH_OWNER)) {
    stopSpeaking();
  }
  if (container) {
    container.remove();
  }
  region.clear();
  toolbar = undefined;
  modeButton = undefined;
  clearOutsideClickHandlers();
  currentTranslationError = undefined;

  container = document.createElement("div");
  container.className = "ocr-translate-overlay";
  container.classList.add("is-status");
  renderRegionLayers();

  if (showSourceLanguageToolbar) {
    toolbar = createOcrRecoveryToolbar();
    container.append(toolbar);
  }
  statusChip = chip;
  container.append(statusChip);

  (uiRoot ?? document.documentElement).append(container);
  if (toolbar) {
    positionToolbar();
  }
  positionChip(statusChip);
  ensureGlobalHandlers();
}

function ensureGlobalHandlers(): void {
  if (!keydownHandler) {
    keydownHandler = (event: KeyboardEvent): void => {
      if (event.key !== "Shift") {
        loneShiftDown = false;
      } else if (!event.repeat) {
        loneShiftDown = !event.ctrlKey && !event.altKey && !event.metaKey;
      }
      // During text composition, Escape belongs to the input method.
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        // Close an open language list or the ⋯ menu before the overlay itself.
        const openControlButton = toolbar?.querySelector<HTMLButtonElement>(
          '.ocr-translate-popup-langpill-button[aria-expanded="true"], .ocr-translate-popup-menu > button[aria-expanded="true"]',
        );
        if (openControlButton) {
          openControlButton.click();
          openControlButton.focus();
          return;
        }
        if (!region.dismissPopover()) {
          closeOverlay();
        }
      }
    };
    document.addEventListener("keydown", keydownHandler, true);
  }
  if (!keyupHandler) {
    keyupHandler = (event: KeyboardEvent): void => {
      if (event.key !== "Shift" || !loneShiftDown) {
        return;
      }
      loneShiftDown = false;
      if (
        modeButton &&
        !modeButton.disabled &&
        !isEditableTarget(event.composedPath()[0])
      ) {
        toggleMode();
      }
    };
    document.addEventListener("keyup", keyupHandler, true);
  }
  if (!pointerdownHandler) {
    pointerdownHandler = (): void => {
      loneShiftDown = false;
    };
    document.addEventListener("pointerdown", pointerdownHandler, true);
  }
  if (!resizeHandler) {
    resizeHandler = (): void => {
      updateAnchor();
      reposition();
    };
    window.addEventListener("resize", resizeHandler);
  }
  if (!scrollHandler) {
    scrollHandler = (): void => reposition();
    window.addEventListener("scroll", scrollHandler, { passive: true });
  }
}

function reposition(): void {
  if (regionSnapshot && currentRect) {
    positionRectElement(regionSnapshot, currentRect);
  }
  const shown = shownRect();
  if (regionBackdrop && shown) {
    positionRectElement(regionBackdrop, shown);
  }
  if (regionFrame && shown) {
    positionRectElement(regionFrame, shown);
  }
  region.reposition();
  if (toolbar) {
    positionToolbar();
  }
  if (statusChip) {
    positionChip(statusChip);
  }
}

function clearOutsideClickHandlers(): void {
  for (const disposeControl of controlDisposers) {
    disposeControl();
  }
  controlDisposers = [];
}

function mountControlPicker(
  picker: ContentControlPicker | undefined,
): HTMLElement | undefined {
  if (!picker) {
    return undefined;
  }
  controlDisposers.push(picker.dispose);
  return picker.element;
}

function createToolbar(): HTMLElement {
  const bar = document.createElement("div");
  bar.className = "ocr-translate-overlay-toolbar";
  bar.append(createToolbarDragHandle(bar));

  const modeButtonWrapper = document.createElement("span");
  modeButtonWrapper.className = "ocr-translate-overlay-mode-button-wrap";
  if (!hasTranslationText) {
    modeButtonWrapper.title = currentTranslationError
      ? t("overlayTranslationUnavailable")
      : t("overlayAlreadyInTargetLanguage");
  }
  modeButtonWrapper.append(createModeButton());

  const controls = config?.controls;
  const sourcePicker = mountControlPicker(
    controls
      ? createOcrSourceLanguagePicker(controls, {
          position: "auto",
          compact: true,
        })
      : undefined,
  );
  const targetPicker = mountControlPicker(
    controls
      ? createTargetLanguagePicker({
          controls,
          target: currentTargetLang,
          position: "auto",
          compact: true,
          onSelect: (targetLang) => {
            currentTargetLang = targetLang;
          },
        })
      : undefined,
  );
  const providerPicker = mountControlPicker(
    controls
      ? createTranslationProviderPicker(controls, { overlay: true })
      : undefined,
  );
  const menu = createMenu();
  controlDisposers.push(menu.dispose);
  const selectButton = iconButton(
    SELECT_REGION_ICON,
    t("panelSelectNewRegion"),
    () => {
      closeOverlay();
      config?.onNewSelection();
    },
  );
  const closeButton = iconButton(CLOSE_ICON, t("commonClose"), () => {
    closeOverlay();
  });
  closeButton.classList.add("ocr-translate-overlay-close");

  const divider = document.createElement("span");
  divider.className = "ocr-translate-overlay-divider";
  divider.setAttribute("aria-hidden", "true");

  if (sourcePicker) {
    bar.append(sourcePicker);
  }
  if (sourcePicker && targetPicker) {
    const direction = document.createElement("span");
    direction.className = "ocr-translate-overlay-direction";
    direction.setAttribute("aria-hidden", "true");
    direction.textContent = "→";
    bar.append(direction);
  }
  if (targetPicker) {
    bar.append(targetPicker);
  }
  if (providerPicker) {
    bar.append(providerPicker);
  }
  bar.append(modeButtonWrapper);
  bar.append(selectButton, menu.element, divider, closeButton);
  return bar;
}

function createOcrRecoveryToolbar(): HTMLElement {
  const bar = document.createElement("div");
  bar.className = "ocr-translate-overlay-toolbar";
  bar.append(createToolbarDragHandle(bar));

  const sourcePicker = mountControlPicker(
    config
      ? createOcrSourceLanguagePicker(config.controls, {
          position: "auto",
          compact: true,
        })
      : undefined,
  );
  if (sourcePicker) {
    bar.append(sourcePicker);
  }

  bar.append(
    iconButton(SELECT_REGION_ICON, t("panelSelectNewRegion"), () => {
      closeOverlay();
      config?.onNewSelection();
    }),
    iconButton(SETTINGS_ICON, t("commonSettings"), openSettings),
  );

  const divider = document.createElement("span");
  divider.className = "ocr-translate-overlay-divider";
  divider.setAttribute("aria-hidden", "true");
  const closeButton = iconButton(CLOSE_ICON, t("commonClose"), () => closeOverlay());
  closeButton.classList.add("ocr-translate-overlay-close");
  bar.append(divider, closeButton);
  return bar;
}

function createModeButton(): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className =
    "ocr-translate-overlay-icon-button ocr-translate-overlay-mode-button";
  button.disabled = !hasTranslationText;
  button.innerHTML = TRANSLATE_ICON;
  modeButton = button;
  updateModeButton();

  button.addEventListener("click", toggleMode);

  return button;
}

function toggleMode(): void {
  // Both views are built from the same toolbar, so only the boxes and the
  // button's own state changes; rebuilding the bar would replay its entry
  // animation on every flip.
  selectedMode = region.mode === "translation" ? "original" : "translation";
  region.setMode(selectedMode);
  updateModeButton();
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

function updateModeButton(): void {
  if (!modeButton) {
    return;
  }
  const showingTranslation = region.mode === "translation";
  const label = t(
    showingTranslation ? "overlayHideTranslation" : "overlayShowTranslation",
  );
  modeButton.setAttribute("aria-pressed", String(showingTranslation));
  modeButton.setAttribute("aria-label", label);
  if (hasTranslationText) {
    modeButton.setAttribute("aria-keyshortcuts", "Shift");
    modeButton.title = `${label} (Shift)`;
  }
}

function createMenu(): ActionMenu {
  const items: Array<ActionMenuItem | ActionMenuChoiceGroup> = [];
  const addItem = (
    iconMarkup: string,
    labelText: string,
    onSelect: () => void,
    separatorBefore = false,
  ): void => {
    items.push({
      icon: iconMarkup,
      label: labelText,
      onSelect,
      separatorBefore,
    });
  };

  if (hasTranslationText) {
    addItem(COPY_ICON, t("overlayCopyAllOriginal"), () => {
      void copyAllText(currentOriginalText);
    });
    addItem(COPY_ICON, t("overlayCopyAllTranslated"), () => {
      void copyAllText(currentDisplayText);
    });
    addItem(SPEAK_ICON, t("overlayReadAllOriginal"), () => {
      region.speakAll("original");
    });
    addItem(SPEAK_ICON, t("overlayReadAllTranslated"), () => {
      region.speakAll("translation");
    });
  } else {
    addItem(COPY_ICON, t("overlayCopyAllText"), () => {
      void copyAllText(currentOriginalText);
    });
    addItem(SPEAK_ICON, t("overlayReadAllText"), () => {
      region.speakAll("original");
    });
  }
  const canRetranslate = Boolean(
    hasTranslationText && currentTargetLang && config,
  );
  if (canRetranslate) {
    addItem(
      RETRANSLATE_ICON,
      t("commonTranslateAgain"),
      () => {
        if (currentTargetLang) {
          config?.controls.selectTargetLanguage(currentTargetLang);
        }
      },
      true,
    );
  }
  addItem(
    PANEL_ICON,
    t("overlayShowInPanel"),
    () => config?.onShowPanel(),
    !canRetranslate,
  );
  const views: Array<{ mode: OverlayMode; label: string }> = [
    { mode: "translation", label: t("optionsOverlayViewTranslation") },
    { mode: "original", label: t("optionsOverlayViewOriginal") },
  ];
  items.push({
    icon: OVERLAY_ICON,
    label: t("overlayInitialView"),
    separatorBefore: true,
    currentLabel: () =>
      views.find((view) => view.mode === defaultMode)?.label ?? "",
    choices: views.map((view) => ({
      label: view.label,
      isChecked: () => defaultMode === view.mode,
      onSelect: () => saveDefaultMode(view.mode),
    })),
  });
  addItem(SETTINGS_ICON, t("commonSettings"), openSettings);
  return createActionMenu({ items, overlay: true });
}

// Same setting as the options page
function saveDefaultMode(next: OverlayMode): void {
  const previous = defaultMode;
  defaultMode = next;
  void setDefaultOverlayMode(next).catch(() => {
    defaultMode = previous;
  });
}

function openSettings(): void {
  void sendRequest({ type: "OPEN_OPTIONS" });
}

function openTranslationSettings(): void {
  void sendRequest({ type: "OPEN_OPTIONS", section: "translation" });
}

function dismissTranslationError(): void {
  if (!statusChip?.classList.contains("is-result-error")) {
    return;
  }
  statusChip.remove();
  statusChip = undefined;
}

async function copyAllText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    return;
  }
}

function createToolbarDragHandle(bar: HTMLElement): HTMLButtonElement {
  const handle = document.createElement("button");
  handle.type = "button";
  handle.className = "ocr-translate-overlay-icon-button ocr-translate-overlay-drag";
  handle.innerHTML = DRAG_HANDLE_ICON;
  handle.title = t("overlayMoveToolbar");
  handle.setAttribute("aria-label", handle.title);

  let drag:
    | { pointerId: number; x: number; y: number; left: number; top: number }
    | undefined;

  const move = (x: number, y: number): void => {
    toolbarPosition = { x, y };
    positionToolbar();
    if (statusChip) {
      positionChip(statusChip);
    }
  };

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
  });
  return handle;
}

function positionToolbar(): void {
  const shown = shownRect();
  if (!toolbar || !shown) {
    return;
  }
  const rect = pageToViewportRect(shown);
  const width = toolbar.offsetWidth || 280;
  const height = toolbar.offsetHeight || 40;
  if (toolbarPosition) {
    toolbarPosition.x = clamp(
      toolbarPosition.x, 8, Math.max(8, window.innerWidth - width - 8),
    );
    toolbarPosition.y = clamp(
      toolbarPosition.y, 8, Math.max(8, window.innerHeight - height - 8),
    );
    toolbar.style.left = `${toolbarPosition.x}px`;
    toolbar.style.top = `${toolbarPosition.y}px`;
    return;
  }
  const x = clamp(
    rect.x + rect.width / 2 - width / 2,
    8,
    Math.max(8, window.innerWidth - width - 8),
  );
  const belowY = rect.y + rect.height + 8;
  const aboveY = rect.y - height - 8;
  // Above the region by default, so the controls sit away from the popovers,
  // which open below their box whenever there is room. Drops below when the
  // region starts too close to the top of the viewport.
  const y =
    aboveY >= 8
      ? aboveY
      : belowY + height <= window.innerHeight - 8
        ? belowY
        : clamp(aboveY, 8, Math.max(8, window.innerHeight - height - 8));
  toolbar.style.left = `${x}px`;
  toolbar.style.top = `${y}px`;
}

function createLoadingChip(status: PipelineStatus): HTMLElement {
  const chip = document.createElement("div");
  chip.className = "ocr-translate-overlay-status is-loading";

  const spinner = document.createElement("div");
  spinner.className = "ocr-translate-overlay-spinner";

  const icon = document.createElement("span");
  icon.className = "ocr-translate-overlay-status-icon";
  icon.innerHTML = RECOGNIZE_TEXT_ICON;

  const label = document.createElement("p");
  label.className = "ocr-translate-overlay-status-label";

  const progress = document.createElement("div");
  progress.className = "ocr-translate-overlay-progress";
  const fill = document.createElement("div");
  fill.className = "ocr-translate-overlay-progress-fill";
  progress.append(fill);

  updateLoadingChip = (next: PipelineStatus): void => {
    label.textContent = pipelineStatusMessage(next);
    const showsSpinner = pipelineStatusShowsSpinner(next);
    spinner.hidden = !showsSpinner;
    icon.hidden = showsSpinner;
    const fraction = pipelineStatusProgress(next);
    progress.hidden = fraction === undefined;
    fill.style.transform = `scaleX(${fraction ?? 0})`;
  };
  updateLoadingChip(status);

  chip.append(
    spinner,
    icon,
    label,
    iconButton(CLOSE_ICON, t("commonClose"), () => closeOverlay()),
    progress,
  );
  return chip;
}

function createErrorChip(args: {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
  onOpenSettings?: () => void;
  onDismiss?: () => void;
  showClose?: boolean;
}): HTMLElement {
  const chip = document.createElement("div");
  chip.className = "ocr-translate-overlay-status is-error";

  const icon = document.createElement("span");
  icon.className = "ocr-translate-overlay-status-warning";
  icon.innerHTML = WARNING_ICON;

  const label = document.createElement("p");
  label.className = "ocr-translate-overlay-status-label";
  label.textContent = args.message;

  chip.append(icon, label);
  if (args.onRetry) {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "ocr-translate-overlay-retry";
    retry.textContent = args.retryLabel ?? t("commonRetry");
    retry.addEventListener("click", args.onRetry, { once: true });
    chip.append(retry);
  }
  if (args.onOpenSettings) {
    chip.append(
      iconButton(SETTINGS_ICON, t("commonSettings"), args.onOpenSettings),
    );
  }
  if (args.showClose !== false) {
    chip.append(
      iconButton(
        CLOSE_ICON,
        args.onDismiss ? t("commonDismiss") : t("commonClose"),
        args.onDismiss ?? (() => closeOverlay()),
      ),
    );
  }
  return chip;
}

function renderRegionLayers(): void {
  regionBackdrop = undefined;
  regionFrame = undefined;
  const shown = shownRect();
  if (container && shown) {
    regionBackdrop = createRegionBackdrop(shown);
    regionFrame = createRegionFrame(shown);
    container.append(regionBackdrop, regionFrame);
  }
  refreshRegionSnapshot();
}

// Put the current snapshot (or none) on screen. Separate from the layers around
// it because it also arrives on its own: it is fetched while the pipeline runs
// and lands under whatever the overlay is already showing.
function refreshRegionSnapshot(): void {
  regionSnapshot?.remove();
  regionSnapshot = undefined;
  if (!container || !currentRect || !currentSnapshot) {
    return;
  }

  const canvas = document.createElement("canvas");
  canvas.className = "ocr-translate-overlay-snapshot";
  canvas.setAttribute("aria-hidden", "true");
  // The backing store keeps the capture's own resolution; CSS scales it to the
  // region, so a HiDPI capture stays sharp.
  canvas.width = currentSnapshot.width;
  canvas.height = currentSnapshot.height;
  const context = canvas.getContext("2d");
  if (!context) {
    return;
  }
  context.drawImage(currentSnapshot, 0, 0);
  positionRectElement(canvas, currentRect);
  // Paints only what the page showed of the image.
  const shown = shownRect();
  if (shown && shown !== currentRect) {
    canvas.style.clipPath = clipShape({
      ...shown,
      x: shown.x - currentRect.x,
      y: shown.y - currentRect.y,
    });
  }
  container.prepend(canvas);
  regionSnapshot = canvas;
}

function createRegionBackdrop(rect: Rect): HTMLElement {
  const backdrop = document.createElement("div");
  backdrop.className = "ocr-translate-overlay-dim";
  positionRectElement(backdrop, rect);
  return backdrop;
}

function createRegionFrame(rect: Rect): HTMLElement {
  const frame = document.createElement("div");
  frame.className = "ocr-translate-overlay-region";
  positionRectElement(frame, rect);
  return frame;
}

function positionChip(chip: HTMLElement): void {
  const shown = shownRect();
  if (!shown) {
    return;
  }
  const rect = pageToViewportRect(shown);
  const width = chip.offsetWidth || 220;
  const height = chip.offsetHeight || 64;
  const x = clamp(
    rect.x + rect.width / 2 - width / 2,
    8,
    Math.max(8, window.innerWidth - width - 8),
  );
  const toolbarRect = toolbar?.getBoundingClientRect();
  const y = toolbarRect && chip.classList.contains("is-error")
    ? toolbarErrorChipY(rect, height, window.innerHeight, toolbarRect)
    : clamp(
        rect.y + rect.height / 2 - height / 2,
        8,
        Math.max(8, window.innerHeight - height - 8),
      );
  chip.style.left = `${x}px`;
  chip.style.top = `${y}px`;
}

export function toolbarErrorChipY(
  rect: Rect,
  height: number,
  viewportHeight: number,
  toolbarRect: Pick<DOMRect, "top" | "bottom">,
): number {
  const margin = 8;
  const maxY = Math.max(margin, viewportHeight - height - margin);
  const candidates =
    toolbarRect.bottom <= rect.y
      ? [rect.y + rect.height + margin, toolbarRect.top - height - margin]
      : [rect.y - height - margin, toolbarRect.bottom + margin];
  return (
    candidates.find((candidate) => candidate >= margin && candidate <= maxY) ??
    clamp(rect.y + rect.height / 2 - height / 2, margin, maxY)
  );
}

function captureAnchor(): void {
  const shown = shownRect();
  if (!shown) {
    anchor = undefined;
    return;
  }

  const rect = pageToViewportRect(shown);
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) {
    return;
  }

  const display = container?.style.display;
  if (container) {
    container.style.display = "none";
  }
  const element = document.elementFromPoint(x, y);
  if (container && display !== undefined) {
    container.style.display = display;
  }

  if (!element || element === document.body || element === document.documentElement) {
    return;
  }

  const anchorRect = element.getBoundingClientRect();
  anchor = {
    element,
    x: anchorRect.left + window.scrollX,
    y: anchorRect.top + window.scrollY,
  };
}

function updateAnchor(): void {
  if (!anchor || !anchor.element.isConnected) {
    return;
  }
  const rect = anchor.element.getBoundingClientRect();
  const x = rect.left + window.scrollX;
  const y = rect.top + window.scrollY;
  const dx = x - anchor.x;
  const dy = y - anchor.y;
  if (dx === 0 && dy === 0) {
    return;
  }

  anchor.x = x;
  anchor.y = y;
  moveCurrentLayout(dx, dy);
}

function moveCurrentLayout(dx: number, dy: number): void {
  if (currentRect) {
    currentRect = { ...currentRect, x: currentRect.x + dx, y: currentRect.y + dy };
  }
  if (currentClip) {
    currentClip = { ...currentClip, x: currentClip.x + dx, y: currentClip.y + dy };
  }
  region.moveBy(dx, dy);
}

function iconButton(
  icon: string,
  label: string,
  onClick: () => void,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ocr-translate-overlay-icon-button";
  button.setAttribute("aria-label", label);
  button.title = label;
  button.innerHTML = icon;
  button.addEventListener("click", onClick);
  return button;
}

// The region, cut to what the page shows of it.
function shownRect(): Rect | undefined {
  if (!currentRect || !currentClip) {
    return currentRect;
  }
  return intersectRect(currentRect, currentClip) ?? currentRect;
}

export function dispose(): void {
  config = undefined;
  closeOverlay();
  uiRoot = undefined;
  currentSnapshot = undefined;
  currentClip = undefined;
}
