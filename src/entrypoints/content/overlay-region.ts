// Draws one OCR result over the image it came from: a translation card per
// paragraph, and an invisible copy of the original text that can be selected.
// The single result overlay uses one region; translating every image on a page
// uses one region per image.

import type {
  LangCode,
  OverlayMode,
  PipelineResult,
  Rect,
} from "@/shared/types";
import {
  buildOverlayLayout,
  extendCard,
  growRect,
  intersectRect,
  moveOverlayLayout,
  fitRectNearBounds,
  separateCards,
  type OverlayLayout,
  type OverlayLine,
} from "./overlay-layout";
import { isSpeaking, requestSpeak, stopSpeaking } from "./tts";
import { startTextSelection } from "./overlay-selection";
import { replaceTextLine } from "./text-correction";
import { estimateSurroundingTint } from "./overlay-background";
import {
  createOverlayPopover,
  OVERLAY_POPOVER_ID,
  type OverlayPopover,
  type OverlayPopoverBox,
} from "./overlay-popover";

export interface OverlayRegionContent {
  result: PipelineResult;
  /** The translation, or the recognized text when there is none. */
  displayText: string;
  /** The page rect the result was recognized from. */
  rect: Rect;
  sourceLang?: LangCode;
  targetLang?: LangCode;
}

export interface OverlayRegionOptions {
  /** Read-aloud owner, so this region stops only its own speech. */
  speechOwner: string;
  /** Unique per region on the page. */
  popoverId?: string;
  /** Whether the popover may offer to correct the recognized text. */
  canEdit(): boolean;
  /** The whole recognized text, after the user corrected part of it. */
  onCorrect(text: string): void;
  onEditingChange?(editing: boolean): void;
}

export interface OverlayRegion {
  readonly rect: Rect | undefined;
  /** The view on screen: the original while editing or without a translation. */
  readonly mode: OverlayMode;
  readonly hasTranslation: boolean;
  /** Lays out the result and draws its boxes into `container`, which must be
   * on the page. `colors` holds the image's pixels, to color the cards. */
  render(
    container: HTMLElement,
    content: OverlayRegionContent,
    mode: OverlayMode,
    colors?: HTMLCanvasElement,
  ): void;
  /** Colors the cards again, from new pixels or none. */
  updateColors(colors: HTMLCanvasElement | undefined): void;
  /** Picks the view shown when there is a translation and nothing is edited. */
  setMode(mode: OverlayMode): void;
  /** Hides the boxes outside this page rect: the part of the image the page
   * shows. Undefined shows them all. Kept until changed, across renders. */
  setClip(clip: Rect | undefined): void;
  reposition(): void;
  moveBy(dx: number, dy: number): void;
  /** Closes the text editor or the popover. False if neither was open. */
  dismissPopover(): boolean;
  speakAll(target: OverlayMode): void;
  /** Removes the boxes and the popover. */
  clear(): void;
}

interface BoxLayer {
  element: HTMLElement;
  boxes: OverlayPopoverBox[];
}

interface CardFit {
  textSize: number;
  sourceWidth: number;
  vertical: boolean;
  expanded: boolean;
  bubbleRoom?: Rect;
}

// Smallest/largest font the auto-fit will use inside a painted box.
const MIN_FONT_PX = 12;
// Cap for horizontal text of ordinary size. Larger lines may go up to
// MAX_FONT_PX_LARGE_HORIZONTAL_SOURCE.
const MAX_FONT_PX_HORIZONTAL_SOURCE = 24;
// Ceiling for large horizontal text such as titles, so a huge headline or a
// logo does not get a card that covers half the image.
const MAX_FONT_PX_LARGE_HORIZONTAL_SOURCE = 32;
const MAX_FONT_PX_VERTICAL_SOURCE = 18;
const MAX_FONT_PX_EXPANDED_VERTICAL_SOURCE = 16;
// Target font for vertical source text, as a share of the column width, and
// the font cap for large horizontal text, as a share of the line height. Latin
// and Cyrillic letters look larger than CJK glyphs at the same size.
const FONT_PER_SOURCE_SIZE = 0.6;
// How far past its frame a panel may spill, in fractions of a line, so a last
// line that only just misses is kept rather than dropped. The frame is only an
// approximate OCR box, so a slight overhang beats losing a line.
const CLAMP_SPILL_LINES = 0.35;

export function createOverlayRegion(
  options: OverlayRegionOptions,
): OverlayRegion {
  const popoverId = options.popoverId ?? OVERLAY_POPOVER_ID;
  let container: HTMLElement | undefined;
  let content: OverlayRegionContent | undefined;
  let layout: OverlayLayout | undefined;
  let rect: Rect | undefined;
  let hasTranslation = false;
  let selectedMode: OverlayMode = "translation";
  let editing = false;
  let boxLayers: Partial<Record<OverlayMode, BoxLayer>> = {};
  let renderedBoxes: OverlayPopoverBox[] = [];
  // How each translation card was fitted, in the order of its boxes.
  let cardFits: CardFit[] = [];
  let popover: OverlayPopover | undefined;
  let activeReadAllMode: OverlayMode | undefined;
  let clip: Rect | undefined;

  const currentMode = (): OverlayMode =>
    editing || !hasTranslation ? "original" : selectedMode;
  const originalText = (): string => content?.result.ocr.text ?? "";

  function render(
    target: HTMLElement,
    next: OverlayRegionContent,
    mode: OverlayMode,
    colors?: HTMLCanvasElement,
  ): void {
    stopOwnSpeech();
    clear();
    container = target;
    content = next;
    rect = next.rect;
    hasTranslation = Boolean(next.result.translation?.text);
    selectedMode = mode;
    layout = buildOverlayLayout({
      ocrText: next.result.ocr.text,
      translationText: next.displayText,
      blocks: next.result.ocr.blocks ?? [],
      imageWidth: next.result.ocr.imageWidth ?? next.rect.width,
      imageHeight: next.result.ocr.imageHeight ?? next.rect.height,
      rect: next.rect,
      orientation: next.result.ocr.orientation,
    });
    popover = createOverlayPopover({
      container: target,
      id: popoverId,
      speechOwner: options.speechOwner,
      getState: () => ({
        boxes: renderedBoxes,
        mode: currentMode(),
        hasTranslation,
        canEdit: options.canEdit(),
        sourceLang: content?.sourceLang,
        targetLang: content?.targetLang,
        selectingFromPopover: selection?.from === "popover",
        selectingFromLayer: selection?.from === "layer",
      }),
      beginSelection: () => beginSelection("popover", target),
      endSelection,
      onEditingChange: setEditing,
      onCorrect: ({ line }, text) => {
        options.onCorrect(
          line === undefined
            ? text
            : replaceTextLine(originalText(), line, text),
        );
      },
    });
    renderBoxes(colors);
  }

  function clear(): void {
    stopOwnSpeech();
    if (container) {
      endSelectionIn(container);
      container.classList.remove("is-editing");
    }
    for (const layer of Object.values(boxLayers)) {
      layer.element.remove();
    }
    popover?.dispose();
    popover = undefined;
    boxLayers = {};
    renderedBoxes = [];
    cardFits = [];
    layout = undefined;
    content = undefined;
    rect = undefined;
    container = undefined;
    hasTranslation = false;
    editing = false;
  }

  function stopOwnSpeech(): void {
    if (isSpeaking(options.speechOwner)) {
      stopSpeaking();
    }
  }

  function setMode(mode: OverlayMode): void {
    // Both views are already built, so only the boxes change.
    stopOwnSpeech();
    selectedMode = mode;
    showBoxLayer();
  }

  // The cards hide the source text, so show the image while it is being corrected.
  function setEditing(next: boolean): void {
    editing = next;
    container?.classList.toggle("is-editing", next);
    showBoxLayer(false);
    options.onEditingChange?.(next);
  }

  function speakAll(target: OverlayMode): void {
    if (isSpeaking(options.speechOwner)) {
      const wasTarget = activeReadAllMode === target;
      stopSpeaking();
      if (wasTarget) {
        return;
      }
    }

    requestSpeak({
      text: target === "original" ? originalText() : (content?.displayText ?? ""),
      lang: target === "original" ? content?.sourceLang : content?.targetLang,
      owner: options.speechOwner,
      onStart: () => {
        activeReadAllMode = target;
        popover?.setWholeSpeechState(true, target);
      },
      onEnd: () => {
        activeReadAllMode = undefined;
        popover?.setWholeSpeechState(false);
      },
    });
  }

  function renderBoxes(colors?: HTMLCanvasElement): void {
    if (!container || !layout) {
      return;
    }
    endSelectionIn(container);
    for (const layer of Object.values(boxLayers)) {
      layer.element.remove();
    }
    popover?.clearBoxes();
    boxLayers = {};

    const modes: OverlayMode[] = hasTranslation
      ? ["translation", "original"]
      : ["original"];
    for (const layerMode of modes) {
      const layer = document.createElement("div");
      layer.className = "ocr-translate-overlay-box-layer";
      container.append(layer);
      const boxes =
        layerMode === "translation"
          ? renderTranslationBoxes(layout, layer)
          : renderSourceBoxes(layout, layer);
      applyBoxAngles(boxes);
      boxLayers[layerMode] = { element: layer, boxes };
    }

    showBoxLayer(false);
    applyClip();
    refreshTranslationBackgrounds(colors);
  }

  // The layers cover the window, so the clip is drawn in window coordinates.
  function applyClip(): void {
    const shape = clip && clipShape(pageToViewportRect(clip));
    for (const layer of Object.values(boxLayers)) {
      if (shape) {
        layer.element.style.clipPath = shape;
      } else {
        layer.element.style.removeProperty("clip-path");
      }
    }
  }

  function refreshTranslationBackgrounds(colors?: HTMLCanvasElement): void {
    const layer = boxLayers.translation;
    const capture = rect;
    if (!layer || !layout || !capture) {
      return;
    }
    for (const box of layer.boxes) {
      box.element.style.removeProperty("--ocr-text-background");
      box.element.style.removeProperty("--ocr-text-foreground");
    }
    if (!colors) {
      return;
    }
    const context = colors.getContext("2d");
    if (!context) {
      return;
    }
    let pixels: ImageData;
    try {
      pixels = context.getImageData(0, 0, colors.width, colors.height);
    } catch {
      return;
    }
    const groups = layout.segmented
      ? layout.paragraphs.map((paragraph) => ({
          paragraphs: [paragraph],
          source: paragraph.sourceRect,
        }))
      : [
          {
            paragraphs: layout.paragraphs,
            source: layout.combinedSourceRect,
          },
        ];
    const covers = groups.map(({ paragraphs, source }, index) => {
      const box = layer.boxes[index];
      if (!box?.content.translated.trim()) {
        return undefined;
      }
      const tint = estimateSurroundingTint(
        pixels,
        capture,
        paragraphs.flatMap((paragraph) => paragraph.lines),
      );
      if (!tint) {
        return undefined;
      }
      box.element.style.setProperty("--ocr-text-background", tint.background);
      box.element.style.setProperty("--ocr-text-foreground", tint.foreground);
      // The combined card is upright, so it cannot cover tilted text.
      const coverable = paragraphs.every(
        (paragraph) => !paragraph.vertical && paragraph.angle === box.angle,
      );
      if (!coverable || tint.margin === undefined || tint.room === undefined) {
        return undefined;
      }
      const room = intersectRect(growRect(source, tint.room), capture);
      if (room) {
        refitTruncatedCard(layer, index, room);
      }
      return growRect(source, tint.margin);
    });
    layer.boxes.forEach((box, index) => {
      const cover = covers[index];
      // Checked against cards already extended, so two cannot both reach over each other.
      const extended =
        cover && extendCard(layer.boxes.map((other) => other.rect), index, cover);
      if (extended) {
        box.rect = extended;
        box.element.classList.add("is-extended");
        positionRectElement(box.element, extended);
      }
    });
  }

  // Fit a truncated translation again, in the free room around its source text.
  function refitTruncatedCard(layer: BoxLayer, index: number, room: Rect): void {
    const box = layer.boxes[index];
    const fit = cardFits[index];
    // A tilted card cannot be measured, and a bubble has its own room.
    if (
      box.angle !== 0 ||
      fit.bubbleRoom ||
      !box.element.querySelector(".ocr-translate-overlay-truncation-marker")
    ) {
      return;
    }
    const cards = layer.boxes.map((other) => other.rect);
    const extended = extendCard(cards, index, room);
    if (!extended) {
      return;
    }
    // A hidden layer cannot be measured.
    const { hidden } = layer.element;
    layer.element.hidden = false;
    positionRectElement(box.element, extended);
    fitTranslationCard(box.element, fit);
    const center = centerPoint(extended);
    shrinkBoxesToCards([box], [{ center, slide: center }]);
    layer.element.hidden = hidden;
  }

  function showBoxLayer(dismissPopover = true): void {
    if (dismissPopover) {
      if (container) {
        endSelectionIn(container);
      }
      popover?.clearBoxes();
    }
    const mode = currentMode();
    for (const [layerMode, layer] of Object.entries(boxLayers)) {
      layer.element.hidden = layerMode !== mode;
    }
    renderedBoxes = boxLayers[mode]?.boxes ?? [];
  }

  function renderTranslationBoxes(
    current: OverlayLayout,
    overlayContainer: HTMLElement,
  ): OverlayPopoverBox[] {
    const boxes: OverlayPopoverBox[] = [];
    const fitOptions: Array<CardFit & {
      /** Where the card is centred before cards are moved apart. */
      center: Rect;
      slide: Rect;
    }> = [];
    // Without a per-paragraph split, one combined box, so the whole translation is
    // never misattributed to a single region.
    if (!current.segmented) {
      const vertical =
        current.paragraphs.length > 0 &&
        current.paragraphs.every((paragraph) => paragraph.vertical);
      const box = createTranslationBox(
        current.combinedRect,
        current.combinedTranslation,
        vertical,
      );
      overlayContainer.append(box);
      addRenderedBox(boxes, {
        element: box,
        rect: current.combinedRect,
        angle: 0,
        content: {
          original: originalText(),
          translated: current.combinedTranslation,
        },
      });
      fitOptions.push({
        vertical,
        expanded: current.combinedRect.width > current.combinedSourceRect.width,
        textSize: current.combinedTextSize,
        sourceWidth: current.combinedSourceRect.width,
        center: centerPoint(current.combinedRect),
        slide: centerPoint(current.combinedRect),
      });
    } else {
      current.paragraphs.forEach((paragraph) => {
        const box = createTranslationBox(
          paragraph.translationRect,
          paragraph.translated ?? "",
          paragraph.vertical,
        );
        overlayContainer.append(box);
        addRenderedBox(boxes, {
          element: box,
          rect: paragraph.translationRect,
          angle: paragraph.angle,
          content: {
            original: paragraph.original,
            translated: paragraph.translated ?? "",
          },
          line: paragraph.line,
        });
        fitOptions.push({
          vertical: paragraph.vertical,
          expanded: paragraph.translationRect.width > paragraph.sourceRect.width,
          textSize: paragraph.textSize,
          sourceWidth: paragraph.sourceRect.width,
          bubbleRoom: paragraph.bubbleRoom,
          // A card in a bubble covers its source text; the rest stay centred in
          // their room, which keeps them inside the capture.
          center: centerPoint(
            paragraph.bubbleRoom ? paragraph.sourceRect : paragraph.translationRect,
          ),
          // A card may slide within its bubble, or else over its source text. A
          // tilted card stays put: sliding it would drag it off its text.
          slide:
            paragraph.angle !== 0
              ? centerPoint(paragraph.translationRect)
              : (paragraph.bubbleRoom ?? paragraph.sourceRect),
        });
      });
    }

    cardFits = fitOptions;
    boxes.forEach((box, index) => {
      fitTranslationCard(box.element, fitOptions[index]);
    });
    shrinkBoxesToCards(
      boxes,
      fitOptions.map((fit) => ({
        slide: fit.slide,
        center: fit.center,
        room: fit.bubbleRoom,
      })),
    );
    return boxes;
  }

  // Shrink each box from the room it was given to its fitted card, shift a card
  // that spills out of its bubble back inside, then move cards apart where they
  // overlap. Boxes keep the card's size for hovering and for placing the popover.
  function shrinkBoxesToCards(
    boxes: OverlayPopoverBox[],
    places: Array<{ slide: Rect; center: Rect; room?: Rect }>,
  ): void {
    const cards = boxes.map((box, index) => {
      const panel = box.element.firstElementChild;
      const width = panel instanceof HTMLElement ? panel.offsetWidth : box.rect.width;
      const height =
        panel instanceof HTMLElement ? panel.offsetHeight : box.rect.height;
      const { slide, center, room } = places[index];
      const card = {
        x: center.x - width / 2,
        y: center.y - height / 2,
        width,
        height,
      };
      return { rect: room ? fitRectNearBounds(card, room) : card, slide };
    });
    const placed = separateCards(cards, rect);
    boxes.forEach((box, index) => {
      box.rect = placed[index];
      positionRectElement(box.element, box.rect);
    });
  }

  function renderSourceBoxes(
    current: OverlayLayout,
    overlayContainer: HTMLElement,
  ): OverlayPopoverBox[] {
    const boxes: OverlayPopoverBox[] = [];
    if (hasTranslation && !current.segmented) {
      const box = createBox(
        current.combinedSourceRect,
        originalText(),
        current.paragraphs.flatMap((paragraph) => paragraph.lines),
        0,
      );
      overlayContainer.append(box);
      addRenderedBox(boxes, {
        element: box,
        rect: current.combinedSourceRect,
        angle: 0,
        content: {
          original: originalText(),
          translated: current.combinedTranslation,
        },
      });
    } else {
      current.paragraphs.forEach((paragraph) => {
        const source = paragraph.sourceRect;
        const box = createBox(
          source,
          paragraph.original,
          paragraph.lines,
          paragraph.angle,
        );
        overlayContainer.append(box);
        addRenderedBox(boxes, {
          element: box,
          rect: source,
          angle: paragraph.angle,
          content: {
            original: paragraph.original,
            translated: paragraph.translated ?? "",
          },
          line: paragraph.line,
        });
      });
    }
    fitTextLayers(boxes);
    return boxes;
  }

  function addRenderedBox(
    boxes: OverlayPopoverBox[],
    box: OverlayPopoverBox,
  ): void {
    const index = boxes.push(box) - 1;
    popover?.attach(box.element, index);
  }

  function createTranslationBox(
    boxRect: Rect,
    text: string,
    vertical: boolean,
  ): HTMLElement {
    const box = document.createElement("div");
    box.className =
      "ocr-translate-overlay-box ocr-translate-overlay-translation-box";
    box.tabIndex = 0;
    box.setAttribute("role", "button");
    box.setAttribute("aria-haspopup", "dialog");
    box.setAttribute("aria-controls", popoverId);
    positionRectElement(box, boxRect);

    const panel = document.createElement("span");
    panel.className = "ocr-translate-overlay-translation-text";
    panel.classList.toggle("is-vertical-source", vertical);
    panel.textContent = text;
    panel.dir = "auto";
    if (content?.targetLang) {
      panel.lang = content.targetLang;
    }
    box.append(panel);

    // Dragging out of the box would otherwise run the selection on into the page.
    box.addEventListener("pointerdown", () => {
      if (container) {
        beginSelection("box", container);
      }
    });
    return box;
  }

  function createBox(
    boxRect: Rect,
    text: string,
    lines: OverlayLine[],
    angle: number,
  ): HTMLElement {
    const box = document.createElement("div");
    box.className = "ocr-translate-overlay-box ocr-translate-overlay-frame-box";
    box.tabIndex = 0;
    box.setAttribute("role", "button");
    box.setAttribute("aria-haspopup", "dialog");
    box.setAttribute("aria-controls", popoverId);
    positionRectElement(box, boxRect);
    box.dir = "auto";

    // The box text is for screen readers only; the visible text stays in the page
    // image, with the selectable copy of it laid over the glyphs below.
    const label = document.createElement("span");
    label.className = "ocr-translate-overlay-sr-only";
    label.textContent = text;
    if (content?.sourceLang) {
      label.lang = content.sourceLang;
    }
    box.append(label, createTextLayer(lines, boxRect, angle));
    return box;
  }

  // An invisible, selectable copy of the recognized text, one span per detected
  // OCR line, laid over the image's own glyphs. Selecting it draws the highlight
  // across the image text instead of over a hidden translation. Each span is
  // stretched to its line's box (`fitTextLayers`) so the two roughly line up, and
  // each takes its own line's orientation: one box can gather lines of both, when
  // a translation that didn't split per paragraph puts the whole capture in the
  // combined box.
  function createTextLayer(
    lines: OverlayLine[],
    boxRect: Rect,
    angle: number,
  ): HTMLElement {
    const layer = document.createElement("div");
    layer.className = "ocr-translate-overlay-text-layer";
    let mouseSelection = false;
    layer.addEventListener("pointerdown", (event) => {
      mouseSelection = event.pointerType === "mouse";
      if (container) {
        beginSelection("layer", container);
      }
    });
    layer.addEventListener("mousedown", (event) => {
      if (!mouseSelection) return;
      stopTextSelection?.();
      stopTextSelection = startTextSelection(event, layer, angle, endSelection);
    });
    // The screen-reader label above already carries the text.
    layer.setAttribute("aria-hidden", "true");

    for (const [index, line] of lines.entries()) {
      if (!line.text) {
        continue;
      }
      for (const piece of textLayerPieces(line, boxRect, angle)) {
        if (!piece.text) {
          continue;
        }
        const span = createTextLayerPiece(piece, line.vertical);
        span.dataset.line = `${index}`;
        span.dataset.character = `${Boolean(line.chars?.length)}`;
        layer.append(span);
      }
    }
    return layer;
  }

  return {
    get rect() {
      return rect;
    },
    get mode() {
      return currentMode();
    },
    get hasTranslation() {
      return hasTranslation;
    },
    render,
    updateColors: refreshTranslationBackgrounds,
    setMode,
    setClip(next) {
      clip = next;
      applyClip();
    },
    reposition() {
      Object.values(boxLayers).forEach((layer) => {
        layer.boxes.forEach((box) => {
          positionRectElement(box.element, box.rect);
        });
      });
      applyClip();
      popover?.reposition();
    },
    moveBy(dx, dy) {
      if (rect) {
        rect = moveRect(rect, dx, dy);
      }
      if (clip) {
        clip = moveRect(clip, dx, dy);
      }
      if (layout) {
        layout = moveOverlayLayout(layout, dx, dy);
      }
      Object.values(boxLayers).forEach((layer) => {
        layer.boxes.forEach((box) => {
          box.rect = moveRect(box.rect, dx, dy);
        });
      });
    },
    dismissPopover: () => popover?.dismiss() ?? false,
    speakAll,
    clear,
  };
}

// Selecting text drags across whatever is under the pointer, and the browser
// happily runs the range on into the page — swallowing the image and every
// other text layer. While a drag is in progress, everything except the part it
// started in is made unselectable, so the selection stays where it began. One
// drag runs at a time, in one region.
type SelectionSource = "popover" | "layer" | "box";
let selection: { from: SelectionSource; container: HTMLElement } | undefined;
let pageUserSelect: string | undefined;
let stopTextSelection: (() => void) | undefined;

function beginSelection(from: SelectionSource, container: HTMLElement): void {
  if (selection) {
    return;
  }
  selection = { from, container };
  container.classList.add(`is-selecting-${from}`);
  pageUserSelect = document.documentElement.style.userSelect;
  document.documentElement.style.userSelect = "none";
  document.addEventListener("pointerup", endSelection, true);
  document.addEventListener("pointercancel", endSelection, true);
}

function endSelection(): void {
  stopTextSelection?.();
  stopTextSelection = undefined;
  if (!selection) {
    return;
  }
  selection.container.classList.remove(`is-selecting-${selection.from}`);
  selection = undefined;
  document.documentElement.style.userSelect = pageUserSelect ?? "";
  pageUserSelect = undefined;
  document.removeEventListener("pointerup", endSelection, true);
  document.removeEventListener("pointercancel", endSelection, true);
}

// Ends a selection unless it runs in another region.
function endSelectionIn(container: HTMLElement): void {
  if (!selection || selection.container === container) {
    endSelection();
  }
}

// Tilts go on last, after every box has been fitted. `fitTextLayers` measures
// with getBoundingClientRect, which reports the wider bounds a rotated element
// covers rather than the box itself, and would size the spans to those.
function applyBoxAngles(boxes: OverlayPopoverBox[]): void {
  boxes.forEach(({ element, angle }) => {
    if (angle !== 0) {
      element.style.transform = `rotate(${angle}rad)`;
    }
  });
}

function centerPoint(rect: Rect): Rect {
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2,
    width: 0,
    height: 0,
  };
}

// Pick the card's font and width. For vertical source text the font aims at
// the source's size; horizontal text starts from the largest font. In
// a speech bubble the card first tries the room inside it: if the text fits
// there at that font, the card keeps the line count it has across the room and
// narrows to even lines. Otherwise, the font shrinks if the text does not fit
// the whole box, down to the minimum, and then words may break. The card then
// takes the narrowest width that keeps the text from growing taller or
// breaking words, but stays as wide as the source text unless the translation
// is shorter. `clampToWholeLines` truncates whatever still overflows.
function fitTranslationCard(
  box: HTMLElement,
  { textSize, sourceWidth, vertical, expanded, bubbleRoom }: CardFit,
): void {
  const panel = box.firstElementChild;
  if (!(panel instanceof HTMLElement)) {
    return;
  }
  // Left over when a card is fitted again.
  panel.style.removeProperty("-webkit-line-clamp");
  panel.style.removeProperty("overflow-wrap");
  // Large horizontal text, such as a title, may get a larger font, in step
  // with its line height.
  const maxFontSize = vertical
    ? expanded
      ? MAX_FONT_PX_EXPANDED_VERTICAL_SOURCE
      : MAX_FONT_PX_VERTICAL_SOURCE
    : clamp(
        Math.round(textSize * FONT_PER_SOURCE_SIZE),
        MAX_FONT_PX_HORIZONTAL_SOURCE,
        MAX_FONT_PX_LARGE_HORIZONTAL_SOURCE,
      );
  const cap = Math.max(
    MIN_FONT_PX,
    Math.min(maxFontSize, Math.floor(box.clientHeight)),
  );
  // Horizontal text keeps the largest font that fits its box, so the card
  // covers the source lines.
  const target =
    vertical && textSize > 0
      ? clamp(Math.round(textSize * FONT_PER_SOURCE_SIZE), MIN_FONT_PX, cap)
      : cap;
  let maxWidth = box.clientWidth;
  // The tallest the card may grow. Raised below when even the smallest font
  // overflows the box, so narrowing never makes that worse.
  let maxHeight = box.clientHeight;
  const fits = (): boolean =>
    panel.offsetHeight <= maxHeight && !textOverflowsPanel(panel);

  // Without hyphenation a word too long for the line overflows, which `fits`
  // can see. Hyphenation would hide it by splitting the word.
  panel.style.hyphens = "manual";
  box.style.fontSize = `${target}px`;

  const roomWidth = bubbleRoom ? Math.min(maxWidth, bubbleRoom.width) : 0;
  panel.style.width = `${roomWidth}px`;
  if (
    bubbleRoom &&
    panel.offsetHeight <= Math.min(maxHeight, bubbleRoom.height) &&
    !textOverflowsPanel(panel)
  ) {
    maxWidth = roomWidth;
    maxHeight = panel.offsetHeight;
  } else {
    panel.style.width = `${maxWidth}px`;
    if (!fits()) {
      const font =
        largestFit(MIN_FONT_PX, target - 1, (size) => {
          box.style.fontSize = `${size}px`;
          return fits();
        }) ?? MIN_FONT_PX;
      box.style.fontSize = `${font}px`;
      if (!fits()) {
        // Still too big at the smallest font: break words rather than cut them.
        panel.style.removeProperty("hyphens");
        maxHeight = Math.max(maxHeight, panel.offsetHeight);
      }
    }
  }

  // Narrow without hyphenation even where the text needs it: the browser would
  // otherwise split words to keep the line count while the card narrows.
  const hyphens = panel.style.hyphens;
  panel.style.hyphens = "manual";
  // A one-line translation shorter than the source needs no more room. Read
  // the exact width: offsetWidth rounds, and a line a fraction of a pixel too
  // narrow wraps.
  panel.style.width = "max-content";
  const oneLine = panel.getBoundingClientRect().width;
  const minWidth = Math.ceil(Math.min(sourceWidth, oneLine, maxWidth));
  panel.style.width = `${narrowestFit(minWidth, maxWidth, (width) => {
    panel.style.width = `${width}px`;
    return fits();
  })}px`;
  panel.style.hyphens = hyphens;
  clampToWholeLines(panel, box);
}

// True when a line runs into the panel's side padding or past it. scrollWidth
// cannot tell: Chrome reports no overflow for this box at all, and Firefox only
// once the text passes the padding. A line wider than the panel starts at its
// start edge, so a centred card would show it hugging one side.
function textOverflowsPanel(panel: HTMLElement): boolean {
  const bounds = wordBounds(panel);
  if (!bounds) {
    return false;
  }
  const box = panel.getBoundingClientRect();
  const styles = getComputedStyle(panel);
  const left =
    box.left +
    Number.parseFloat(styles.borderLeftWidth) +
    Number.parseFloat(styles.paddingLeft);
  const right =
    box.right -
    Number.parseFloat(styles.borderRightWidth) -
    Number.parseFloat(styles.paddingRight);
  // Half a pixel of slack for subpixel text positions.
  return bounds.left < left - 0.5 || bounds.right > right + 0.5;
}

// The horizontal extent of the panel's words. Spaces are left out: with
// `pre-wrap` each line keeps its trailing space, which sits past the last word.
function wordBounds(panel: HTMLElement): { left: number; right: number } | undefined {
  const text = panel.firstChild;
  if (!text || text.nodeType !== Node.TEXT_NODE) {
    return undefined;
  }
  const range = document.createRange();
  let left = Number.POSITIVE_INFINITY;
  let right = Number.NEGATIVE_INFINITY;
  for (const word of (text.textContent ?? "").matchAll(/\S+/g)) {
    range.setStart(text, word.index);
    range.setEnd(text, word.index + word[0].length);
    for (const rect of range.getClientRects()) {
      left = Math.min(left, rect.left);
      right = Math.max(right, rect.right);
    }
  }
  return left < right ? { left, right } : undefined;
}

/** The smallest value in [low, high] that `test` accepts, assuming it accepts
 * every value above one it accepts. Returns `high` when none is smaller. */
function narrowestFit(
  low: number,
  high: number,
  test: (value: number) => boolean,
): number {
  let best = high;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (test(mid)) {
      best = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return best;
}

/** The largest value in [low, high] that `test` accepts, assuming it accepts
 * every value below one it accepts. Undefined when it accepts none. */
function largestFit(
  low: number,
  high: number,
  test: (value: number) => boolean,
): number | undefined {
  let best: number | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (test(mid)) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

// Cut a too-long translation to whole lines with an ellipsis rather than at
// whatever glyph the box edge lands on; the popover still carries it in full.
// Set on every box, since one that already fits is under the limit anyway.
function clampToWholeLines(panel: HTMLElement, box: HTMLElement): void {
  // Firefox ignores `text-overflow` on the legacy box the clamp needs, so a word
  // too wide for a line is broken instead. Read before clamping, while the panel
  // still reports its untruncated width.
  if (panel.scrollWidth > panel.clientWidth) {
    panel.style.overflowWrap = "anywhere";
  }
  const styles = getComputedStyle(panel);
  const lineHeight = Number.parseFloat(styles.lineHeight);
  // A unitless `line-height` may come back as the bare multiplier, not px, which
  // parses below the font size; clamping on that would clip mid-glyph.
  const fontSize = Number.parseFloat(styles.fontSize);
  const padding =
    Number.parseFloat(styles.paddingTop) +
    Number.parseFloat(styles.paddingBottom);
  if (
    !Number.isFinite(lineHeight) ||
    !Number.isFinite(fontSize) ||
    lineHeight < fontSize ||
    !Number.isFinite(padding)
  ) {
    return;
  }
  const lines = Math.floor(
    (box.clientHeight - padding) / lineHeight + CLAMP_SPILL_LINES,
  );
  const clampLines = Math.max(1, lines);
  panel.querySelector(".ocr-translate-overlay-truncation-marker")?.remove();
  const contentHeight = panel.scrollHeight - padding;
  panel.style.setProperty("-webkit-line-clamp", `${clampLines}`);
  if (isClampTruncated(contentHeight, clampLines, lineHeight)) {
    panel.append(createTruncationMarker(panel));
  }
}

// Half a line of slack keeps rounding from flagging text that fits.
export function isClampTruncated(
  contentHeight: number,
  clampLines: number,
  lineHeight: number,
): boolean {
  return contentHeight > clampLines * lineHeight + lineHeight / 2;
}

// The clamp's ellipsis looks like one in the text itself, so a marker tells
// a cut-off translation from one that ends in "…".
function createTruncationMarker(panel: HTMLElement): HTMLElement {
  const marker = document.createElement("span");
  marker.className = "ocr-translate-overlay-truncation-marker";
  marker.setAttribute("aria-hidden", "true");
  marker.dataset.end =
    getComputedStyle(panel).direction === "rtl" ? "left" : "right";
  return marker;
}

// Where each piece of a line sits inside the box element, whose own frame a tilt
// turns away from the page's.
//
// One span per character when the recognizer located them, so a selection covers
// exactly the glyphs it crosses. Otherwise the whole line goes in one span,
// stretched to fit, and lands only roughly. A tilted box reads the pieces' own
// tilted boxes, which follow the glyphs where the axis-aligned ones have grown
// around the tilt, and places them in the box's frame.
function textLayerPieces(
  line: OverlayLine,
  boxRect: Rect,
  angle: number,
): Array<{ rect: Rect; text: string }> {
  const pieces = line.chars?.length
    ? line.chars
    : [{ rect: line.rect, oriented: line.oriented, text: line.text }];
  if (angle !== 0) {
    return pieces.map((piece) => ({
      rect: toBoxFrame(piece.oriented?.rect ?? piece.rect, boxRect, angle),
      text: piece.text,
    }));
  }
  return pieces.map((piece) => ({
    rect: {
      ...piece.rect,
      x: piece.rect.x - boxRect.x,
      y: piece.rect.y - boxRect.y,
    },
    text: piece.text,
  }));
}

/** A page rect in the coordinates of a box tilted by `angle`, which the browser
 * rotates about its centre — the one point the two frames share. */
function toBoxFrame(rect: Rect, boxRect: Rect, angle: number): Rect {
  const dx = rect.x + rect.width / 2 - (boxRect.x + boxRect.width / 2);
  const dy = rect.y + rect.height / 2 - (boxRect.y + boxRect.height / 2);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    x: dx * cos + dy * sin + boxRect.width / 2 - rect.width / 2,
    y: dy * cos - dx * sin + boxRect.height / 2 - rect.height / 2,
    width: rect.width,
    height: rect.height,
  };
}

function createTextLayerPiece(
  piece: { rect: Rect; text: string },
  vertical: boolean,
): HTMLElement {
  const span = document.createElement("span");
  span.className = "ocr-translate-overlay-text-layer-line";
  span.textContent = piece.text;
  span.style.left = `${piece.rect.x}px`;
  span.style.top = `${piece.rect.y}px`;
  // Starting size: the piece's thickness. `fitTextLayers` corrects it once it
  // can measure what the font actually paints.
  span.style.fontSize = `${vertical ? piece.rect.width : piece.rect.height}px`;
  if (vertical) {
    span.classList.add("is-vertical");
  }
  span.dataset.x = `${piece.rect.x}`;
  span.dataset.y = `${piece.rect.y}`;
  span.dataset.width = `${piece.rect.width}`;
  span.dataset.height = `${piece.rect.height}`;
  return span;
}

// Fit each span to its OCR line, the way a PDF text layer does. The selection
// band is the font's ascent+descent, which runs 15-20% taller than the em box,
// so the font size comes from what the span actually paints rather than from
// the line's thickness; the length is then stretched to match. Every span is
// measured before anything is written, so the boxes lay out once.
function fitTextLayers(boxes: OverlayPopoverBox[]): void {
  const spans: HTMLElement[] = [];
  for (const box of boxes) {
    spans.push(
      ...box.element.querySelectorAll<HTMLElement>(
        ".ocr-translate-overlay-text-layer-line",
      ),
    );
  }

  const fits = spans.map((span) => {
    const vertical = span.classList.contains("is-vertical");
    const width = Number(span.dataset.width);
    const height = Number(span.dataset.height);
    const painted = paintedRect(span);
    const fontSize = Number.parseFloat(span.style.fontSize);
    // Along the reading direction the line runs; across it the glyphs sit.
    const length = vertical ? height : width;
    const thickness = vertical ? width : height;
    const paintedLength = vertical ? painted.height : painted.width;
    const paintedThickness = vertical ? painted.width : painted.height;
    if (paintedLength <= 0 || paintedThickness <= 0 || !fontSize) {
      return undefined;
    }
    const nextFontSize = (fontSize * thickness) / paintedThickness;
    // Lengths scale with the font size, so the stretch is measured against what
    // the resized span will paint.
    const scale = length / (paintedLength * (nextFontSize / fontSize));
    // Centre the band on the line: the highlight grows around the text's middle.
    const offset = (thickness - nextFontSize) / 2;
    return { fontSize: nextFontSize, scale, offset, vertical };
  });

  spans.forEach((span, index) => {
    const fit = fits[index];
    if (!fit) {
      return;
    }
    span.style.fontSize = `${fit.fontSize}px`;
    if (fit.vertical) {
      span.style.left = `${Number(span.dataset.x) + fit.offset}px`;
      span.style.transform = `scaleY(${fit.scale})`;
    } else {
      span.style.top = `${Number(span.dataset.y) + fit.offset}px`;
      span.style.transform = `scaleX(${fit.scale})`;
    }
  });
}

// The box the selection highlight would cover: the text's own client rect,
// which follows the font's metrics rather than the element's line box.
function paintedRect(span: HTMLElement): DOMRect {
  const range = document.createRange();
  range.selectNodeContents(span);
  return range.getBoundingClientRect();
}

/** A clip-path that keeps only `rect`, in the element's own coordinates. Also
 * hides the element from the pointer outside it. */
export function clipShape(rect: Rect): string {
  const left = rect.x;
  const top = rect.y;
  const right = rect.x + rect.width;
  const bottom = rect.y + rect.height;
  return `polygon(${left}px ${top}px, ${right}px ${top}px, ${right}px ${bottom}px, ${left}px ${bottom}px)`;
}

function moveRect(rect: Rect, dx: number, dy: number): Rect {
  return { ...rect, x: rect.x + dx, y: rect.y + dy };
}

/** Places a fixed element over a page rect, at the current scroll position. */
export function positionRectElement(element: HTMLElement, pageRect: Rect): void {
  const rect = pageToViewportRect(pageRect);
  element.style.left = `${rect.x}px`;
  element.style.top = `${rect.y}px`;
  element.style.width = `${rect.width}px`;
  element.style.height = `${rect.height}px`;
}

export function pageToViewportRect(rect: Rect): Rect {
  return {
    x: rect.x - window.scrollX,
    y: rect.y - window.scrollY,
    width: rect.width,
    height: rect.height,
  };
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(min, value), Math.max(min, max));
}
