import {
  findOcrSourceLanguage,
  OCR_PROVIDERS,
  ocrSourceLanguagesForProvider,
  TRANSLATION_PROVIDERS,
} from "@/providers/catalog";
import {
  resolveTargetLanguage,
  translationTargetLanguages,
} from "@/providers/translation/target-languages";
import {
  checkProviderSetup,
  type ProviderSetupProblem,
} from "@/providers/translation/setup-check";
import {
  isActivationPageSupported,
  isContentScriptUnavailableError,
  isTabActivatable,
} from "@/shared/activation";
import { browser } from "wxt/browser";
import {
  initializeI18n,
  localizeMarkedElements,
  ocrProviderLabel,
  t,
  translationProviderLabel,
} from "@/shared/i18n";
import { isFirefoxLocalFileAccessDenied } from "@/shared/local-file-access";
import { sendRequest, sendToContent } from "@/shared/runtime-messaging";
import {
  createSettingsRepository,
  getDisplayMode,
  getImageHoverButton,
  getPopupMoreSettingsOpen,
  setDisplayMode,
  setImageHoverButton,
  setPopupMoreSettingsOpen,
  type DisplayMode,
} from "@/shared/storage";
import type { Settings } from "@/shared/types";
import {
  CHEVRON_ICON,
  DISPLAY_MODE_ICON,
  IMAGE_ICON,
  LIVE_ICON,
  RECOGNIZE_TEXT_ICON,
  SELECT_AREA_ICON,
  SETTINGS_ICON,
  TRANSLATE_ICON,
  WARNING_ICON,
} from "@/entrypoints/content/icons";
import { languageName } from "@/entrypoints/content/language-picker";
import { fillChoicesFromSelect, initChoiceGroups, part } from "./choice-group";
import "./style.css";

const SETTINGS_ROW_ICONS: Record<string, string> = {
  recognize: RECOGNIZE_TEXT_ICON,
  translate: TRANSLATE_ICON,
  display: DISPLAY_MODE_ICON,
  image: IMAGE_ICON,
};

const settingsRepository = createSettingsRepository();
let currentSettings: Settings;
let pendingSave: Promise<void> = Promise.resolve();

void initPopup();

async function initPopup(): Promise<void> {
  await initializeI18n();
  localizeMarkedElements();
  const elements = getPopupElements();
  elements.openSettings.innerHTML = SETTINGS_ICON;
  requiredElement("select-area-main", HTMLElement).insertAdjacentHTML("afterbegin", SELECT_AREA_ICON);
  requiredElement("live-translate-main", HTMLElement).insertAdjacentHTML("afterbegin", LIVE_ICON);
  for (const icon of document.querySelectorAll<HTMLElement>("[data-row-icon]")) {
    icon.innerHTML = SETTINGS_ROW_ICONS[icon.dataset.rowIcon ?? ""] ?? "";
  }
  const choiceGroups = initChoiceGroups(
    requiredElement("settings-card", HTMLElement),
  );
  elements.openSettings.addEventListener("click", () => {
    void openSettings(elements);
  });
  void initMoreSettings(choiceGroups.closeAll);

  try {
    const [settings, displayMode, imageHoverButton, [activeTab]] =
      await Promise.all([
        settingsRepository.get(),
        getDisplayMode(),
        getImageHoverButton(),
        browser.tabs.query({ active: true, currentWindow: true }),
      ]);
    currentSettings = settings;

    fillLanguageSelect(
      elements.sourceLanguage,
      ocrSourceLanguagesForProvider(settings.ocr.providerId).map(({ id }) => id),
      settings.ocr.sourceLang ?? "auto",
      true,
    );
    fillOcrProviderSelect(elements.ocrProvider, settings.ocr.providerId);
    fillChoicesFromSelect(
      elements.ocrProvider,
      requiredElement("ocr-provider-choices", HTMLElement),
    );
    fillLanguageSelect(
      elements.targetLanguage,
      translationTargetLanguages(settings.translation.providerId),
      settings.translation.targetLang,
    );
    fillProviderSelect(
      elements.translationProvider,
      settings.translation.providerId,
    );
    fillChoicesFromSelect(
      elements.translationProvider,
      requiredElement("translation-provider-choices", HTMLElement),
    );
    for (const input of elements.displayModeInputs) {
      input.checked = input.value === displayMode;
    }
    choiceGroups.refresh();
    elements.imageHoverButton.checked = imageHoverButton;
    const checkProvider = initProviderSetup();
    checkProvider(settings);

    elements.controls.addEventListener("change", (event) => {
      // The switch belongs to the tab, not to the settings.
      if (event.target === elements.translateAllImages) {
        return;
      }
      const providerChanged =
        elements.translationProvider.value !==
        currentSettings.translation.providerId;
      const ocrProviderId = elements.ocrProvider.value;
      if (ocrProviderId !== currentSettings.ocr.providerId) {
        // Keep the language when the new model can read it.
        fillLanguageSelect(
          elements.sourceLanguage,
          ocrSourceLanguagesForProvider(ocrProviderId).map(({ id }) => id),
          findOcrSourceLanguage(elements.sourceLanguage.value, ocrProviderId)
            ? elements.sourceLanguage.value
            : "auto",
          true,
        );
      }
      const supportedLanguages = translationTargetLanguages(
        elements.translationProvider.value,
      );
      fillLanguageSelect(
        elements.targetLanguage,
        supportedLanguages,
        resolveTargetLanguage(elements.targetLanguage.value, supportedLanguages),
      );
      currentSettings = {
        ...currentSettings,
        ocr: {
          ...currentSettings.ocr,
          providerId: ocrProviderId,
          sourceLang: elements.sourceLanguage.value,
        },
        translation: {
          ...currentSettings.translation,
          targetLang: elements.targetLanguage.value,
          providerId: elements.translationProvider.value,
        },
      };
      queuePopupSave(elements);
      if (providerChanged) {
        checkProvider(currentSettings);
      }
    });

    elements.selectArea.addEventListener("click", () => {
      void startPageAction(elements, "START_SELECTION");
    });
    elements.liveTranslate.addEventListener("click", () => {
      void startPageAction(elements, "START_LIVE_SELECTION");
    });
    setActionsDisabled(elements, false);

    if (
      typeof activeTab?.id !== "number" ||
      !(await isTabActivatable(activeTab, sendToContent))
    ) {
      disableSelection(elements, t("popupRestrictedPage"));
    } else if (
      await isFirefoxLocalFileAccessDenied(browser, activeTab.url)
    ) {
      disableSelection(elements, t("popupLocalFilePermission"));
    } else {
      await initTranslateAllImages(elements, activeTab.id);
    }
  } catch (error) {
    console.error("[Screen OCR Translator] Failed to initialize popup", error);
    disableSelection(elements, t("popupCouldNotStart"));
  }
}

// The card's last row shows or hides the less used settings.
async function initMoreSettings(closeChoices: () => void): Promise<void> {
  const toggle = requiredElement("more-settings-toggle", HTMLButtonElement);
  const rows = requiredElement("more-settings", HTMLElement);
  const label = part(toggle, ".settings-more-label", HTMLElement);
  part(toggle, ".settings-more-icon", HTMLElement).innerHTML = CHEVRON_ICON;
  const show = (open: boolean): void => {
    rows.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    label.textContent = t(open ? "popupFewerSettings" : "popupMoreSettings");
  };
  show(await getPopupMoreSettingsOpen());
  toggle.addEventListener("click", () => {
    const open = toggle.getAttribute("aria-expanded") !== "true";
    // Collapsing asks for a shorter popup, so also close any open list.
    if (!open) {
      closeChoices();
    }
    show(open);
    void setPopupMoreSettingsOpen(open).catch(() => {});
  });
}

function fillLanguageSelect(
  select: HTMLSelectElement,
  languages: readonly string[],
  selected: string,
  includeAuto = false,
): void {
  const entries = languages
    .filter((code) => code !== "auto")
    .map((code) => ({ code, label: languageName(code) }))
    .sort((a, b) => a.label.localeCompare(b.label));

  if (includeAuto) {
    entries.unshift({ code: "auto", label: t("commonAuto") });
  }
  if (!entries.some(({ code }) => code === selected)) {
    entries.unshift({ code: selected, label: languageName(selected) });
  }

  select.replaceChildren(
    ...entries.map(({ code, label }) => {
      const option = document.createElement("option");
      option.value = code;
      option.textContent = label;
      option.selected = code === selected;
      return option;
    }),
  );
}

function fillOcrProviderSelect(
  select: HTMLSelectElement,
  selected: string,
): void {
  select.replaceChildren(
    ...OCR_PROVIDERS.map(({ id }) => {
      const option = document.createElement("option");
      option.value = id;
      option.textContent = ocrProviderLabel(id);
      option.selected = id === selected;
      return option;
    }),
  );
}

function fillProviderSelect(
  select: HTMLSelectElement,
  selected: string,
): void {
  const providers = TRANSLATION_PROVIDERS.map(({ id }) => id);
  if (!providers.includes(selected as (typeof providers)[number])) {
    providers.unshift(selected as (typeof providers)[number]);
  }
  select.replaceChildren(
    ...providers.map((id) => {
      const option = document.createElement("option");
      option.value = id;
      option.textContent = translationProviderLabel(id);
      option.selected = id === selected;
      return option;
    }),
  );
}

function queuePopupSave(elements: PopupElements): void {
  const nextSettings = currentSettings;
  const nextDisplayMode: DisplayMode = elements.displayModeInputs.some(
    (input) => input.checked && input.value === "panel",
  )
    ? "panel"
    : "overlay";
  const nextImageHoverButton = elements.imageHoverButton.checked;
  pendingSave = pendingSave.catch(() => {}).then(async () => {
    await settingsRepository.set(nextSettings);
    await setDisplayMode(nextDisplayMode);
    await setImageHoverButton(nextImageHoverButton);
  });
  void pendingSave.then(clearSaveError, (error: unknown) => {
    console.error(
      "[Screen OCR Translator] Failed to save popup settings",
      error,
    );
    showSettingsSaveError();
  });
}

async function startPageAction(
  elements: PopupElements,
  type: "START_SELECTION" | "START_LIVE_SELECTION",
): Promise<void> {
  setActionsDisabled(elements, true);
  elements.openSettings.disabled = true;
  elements.controls.disabled = true;
  showMessage(elements, t("popupStartingSelection"), false);

  try {
    await pendingSave;
  } catch {
    setActionsDisabled(elements, false);
    elements.openSettings.disabled = false;
    elements.controls.disabled = false;
    showSettingsSaveError();
    return;
  }

  try {
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    });
    // A hidden URL may still be a usable page, e.g. blob:. Let messaging decide.
    if (
      typeof tab?.id !== "number" ||
      (tab.url && !isActivationPageSupported(tab.url))
    ) {
      disableSelection(elements, t("popupRestrictedPage"));
      return;
    }
    await sendToContent(tab.id, { type }, { frameId: 0 });
    window.close();
  } catch (error) {
    const [tab] = await browser.tabs.query({
      active: true,
      currentWindow: true,
    });
    if (isContentScriptUnavailableError(error)) {
      let message: string;
      if (await isFirefoxLocalFileAccessDenied(browser, tab?.url)) {
        message = t("popupLocalFilePermission");
      } else if (!tab || !isActivationPageSupported(tab.url)) {
        // A known restricted page (chrome://, devtools://, …) where a content
        // script can never run, or a tab we can no longer identify.
        message = t("popupRestrictedPage");
      } else {
        // A regular web page without our content script, e.g. a tab that was
        // opened before the extension was installed. Reloading injects it.
        message = t("popupReloadPage");
      }
      disableSelection(elements, message);
      return;
    }

    console.error("[Screen OCR Translator] Failed to start popup action", error);
    setActionsDisabled(elements, false);
    elements.openSettings.disabled = false;
    elements.controls.disabled = false;
    showMessage(elements, t("popupCouldNotStart"));
  }
}

async function openSettings(elements: PopupElements): Promise<void> {
  const actionsWereDisabled = elements.selectArea.disabled;
  elements.openSettings.disabled = true;
  setActionsDisabled(elements, true);
  elements.controls.disabled = true;
  try {
    await pendingSave;
  } catch {
    elements.openSettings.disabled = false;
    setActionsDisabled(elements, actionsWereDisabled);
    elements.controls.disabled = false;
    showSettingsSaveError();
    return;
  }

  await browser.runtime.openOptionsPage();
  window.close();
}

// A warning under the provider row when the chosen provider's setup has a
// problem, such as a missing key. Returns a function that checks again.
function initProviderSetup(): (settings: Settings) => void {
  const box = requiredElement("provider-setup", HTMLElement);
  const text = part(box, ".provider-setup-text", HTMLElement);
  part(box, ".provider-setup-icon", HTMLElement).innerHTML = WARNING_ICON;
  let checkId = 0;
  return (settings) => {
    // Only the latest check may show, as the LLM check waits for the server.
    const id = ++checkId;
    box.hidden = true;
    void checkProviderSetup(settings.translation).then(
      (problem) => {
        if (id !== checkId) {
          return;
        }
        text.textContent = problem ? providerSetupMessage(problem) : "";
        box.hidden = !problem;
      },
      () => {},
    );
  };
}

function providerSetupMessage(problem: ProviderSetupProblem): string {
  switch (problem.kind) {
    case "deepl-key":
      return t("errorDeepLKeyRequired");
    case "llm-endpoint":
      return t("popupLlmEndpointMissing");
    case "llm-unreachable":
      return t("errorLlmUnreachable", problem.detail);
    case "llm-rejected":
      return t("errorLlmRequest", problem.detail);
  }
}

function showSettingsSaveError(): void {
  showMessage(
    getPopupElements(),
    t("popupCouldNotSaveSettings"),
    true,
    "save",
  );
}

function clearSaveError(): void {
  const { message } = getPopupElements();
  if (message.dataset.kind === "save") {
    message.hidden = true;
    delete message.dataset.kind;
  }
}

// The buttons that start something on the page. The switch for images waits
// until its state for the tab is known.
function setActionsDisabled(elements: PopupElements, disabled: boolean): void {
  elements.selectArea.disabled = disabled;
  elements.liveTranslate.disabled = disabled;
  elements.translateAllImages.disabled =
    disabled || elements.translateAllImages.dataset.ready !== "true";
}

// The switch that translates images automatically in this tab.
async function initTranslateAllImages(
  elements: PopupElements,
  tabId: number,
): Promise<void> {
  try {
    elements.translateAllImages.checked = await sendRequest<boolean>({
      type: "GET_PAGE_IMAGES_AUTO",
      tabId,
    });
  } catch {
    elements.translateAllImages.checked = false;
  }
  elements.translateAllImages.dataset.ready = "true";
  elements.translateAllImages.disabled = elements.selectArea.disabled;
  elements.translateAllImages.addEventListener("change", () => {
    void setTranslateAllImages(elements, tabId);
  });
}

async function setTranslateAllImages(
  elements: PopupElements,
  tabId: number,
): Promise<void> {
  const enabled = elements.translateAllImages.checked;
  elements.translateAllImages.disabled = true;
  try {
    // Images are read with the settings, so a change must be saved first.
    await pendingSave;
    await sendRequest({ type: "SET_PAGE_IMAGES_AUTO", tabId, enabled });
  } catch (error) {
    elements.translateAllImages.checked = !enabled;
    showMessage(
      elements,
      isContentScriptUnavailableError(error)
        ? t("popupReloadPage")
        : t("popupCouldNotStart"),
    );
  } finally {
    elements.translateAllImages.disabled = false;
  }
}


function disableSelection(elements: PopupElements, message: string): void {
  setActionsDisabled(elements, true);
  elements.openSettings.disabled = false;
  elements.controls.disabled = false;
  showMessage(elements, message);
}

function showMessage(
  elements: PopupElements,
  message: string,
  isError = true,
  kind?: string,
): void {
  elements.message.textContent = message;
  elements.message.hidden = false;
  elements.message.classList.toggle("is-neutral", !isError);
  if (kind) {
    elements.message.dataset.kind = kind;
  } else {
    delete elements.message.dataset.kind;
  }
}

interface PopupElements {
  controls: HTMLFieldSetElement;
  sourceLanguage: HTMLSelectElement;
  targetLanguage: HTMLSelectElement;
  ocrProvider: HTMLSelectElement;
  translationProvider: HTMLSelectElement;
  displayModeInputs: HTMLInputElement[];
  imageHoverButton: HTMLInputElement;
  translateAllImages: HTMLInputElement;
  openSettings: HTMLButtonElement;
  selectArea: HTMLButtonElement;
  liveTranslate: HTMLButtonElement;
  message: HTMLParagraphElement;
}

function getPopupElements(): PopupElements {
  return {
    controls: requiredElement("controls", HTMLFieldSetElement),
    sourceLanguage: requiredElement("source-language", HTMLSelectElement),
    targetLanguage: requiredElement("target-language", HTMLSelectElement),
    ocrProvider: requiredElement("ocr-provider", HTMLSelectElement),
    translationProvider: requiredElement(
      "translation-provider",
      HTMLSelectElement,
    ),
    displayModeInputs: Array.from(
      document.querySelectorAll<HTMLInputElement>(
        'input[name="display-mode"]',
      ),
    ),
    imageHoverButton: requiredElement("image-hover-button", HTMLInputElement),
    translateAllImages: requiredElement("translate-all-images", HTMLInputElement),
    openSettings: requiredElement("open-settings", HTMLButtonElement),
    selectArea: requiredElement("select-area", HTMLButtonElement),
    liveTranslate: requiredElement("live-translate", HTMLButtonElement),
    message: requiredElement("message", HTMLParagraphElement),
  };
}

function requiredElement<T extends Element>(
  id: string,
  constructor: { new (): T },
): T {
  const element = document.getElementById(id);
  if (!(element instanceof constructor)) {
    throw new Error(`Missing popup element: ${id}`);
  }
  return element;
}
