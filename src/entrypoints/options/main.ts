import {
  findOcrSourceLanguage,
  OCR_PROVIDERS,
  ocrSourceLanguagesForProvider,
  TRANSLATION_PROVIDERS,
} from "@/providers/catalog";
import {
  baseUrlProblem,
  fetchAvailableModels,
  testLlmConnection,
} from "@/providers/translation/openai";
import { checkDeepLKey } from "@/providers/translation/deepl";
import { resolveTargetLanguage, translationTargetLanguages } from "@/providers/translation/target-languages";
import { translationProviderIcon } from "@/entrypoints/content/icons";
import {
  createLanguagePill,
  languageName,
  type LanguagePill,
} from "@/entrypoints/content/language-picker";
import { replaceSelectWithOptionPicker } from "@/entrypoints/content/option-picker";
import {
  createSettingsRepository,
  getDefaultOverlayMode,
  getDisplayMode,
  getAdjustSelection,
  getImageHoverButton,
  setDisplayMode,
  setDefaultOverlayMode,
  setAdjustSelection,
  setImageHoverButton,
  setUiLocale,
  normalizeUiLocale,
  watchSettings,
} from "@/shared/storage";
import {
  initializeI18n,
  localizeMarkedElements,
  ocrProviderLabel,
  t,
  translationProviderLabel,
  uiLanguage,
} from "@/shared/i18n";
import type { Settings } from "@/shared/types";
import {
  getStartLiveSelectionShortcut,
  getStartPageImagesShortcut,
  getStartSelectionShortcut,
  openShortcutSettings,
} from "@/shared/shortcut";
import { getWebGpuAdapterStatus } from "@/shared/webgpu";
import { browser } from "wxt/browser";
import "./index.css";

// The extra settings section each translation provider needs on this page.
const TRANSLATION_PROVIDER_SECTIONS: Partial<
  Record<string, "llm" | "deepl">
> = {
  openai: "llm",
  deepl: "deepl",
};

const settingsRepository = createSettingsRepository();
const app = getOptionsRoot();
let statusTimeout: number | undefined;
let pendingSave: Promise<void> = Promise.resolve();

void initOptions();

async function initOptions(): Promise<void> {
  const locale = await initializeI18n();
  localizeMarkedElements();
  const settings = await settingsRepository.get();
  // The settings this page last loaded or saved.
  let shownSettings = JSON.stringify(settings);
  // The popup or a page panel may change settings while this page is open.
  // Reload then, so the form shows them and a save here doesn't undo them.
  watchSettings(() => {
    void queueSave(async () => {
      const current = await settingsRepository.get().catch(() => undefined);
      if (current && JSON.stringify(current) !== shownSettings) {
        location.reload();
      }
    });
  });
  const elements = getOptionsElements();
  elements.uiLocaleSelect.value = locale;
  elements.uiLocaleSelect.addEventListener("change", () => {
    void changeUiLocale();
  });

  async function changeUiLocale(): Promise<void> {
    elements.form.inert = true;
    elements.uiLocaleSelect.disabled = true;
    try {
      await pendingSave;
      await setUiLocale(normalizeUiLocale(elements.uiLocaleSelect.value));
      location.reload();
    } catch (error) {
      pendingSave = Promise.resolve();
      elements.uiLocaleSelect.value = locale;
      elements.uiLocaleSelect.disabled = false;
      elements.form.inert = false;
      showSaveError(error);
    }
  }

  const version = browser.runtime.getManifest().version;
  elements.versionText.textContent = t("optionsVersion", version);
  elements.versionText.href = `https://github.com/OPerepadia/ocr-translator-extension/releases/tag/v${version}`;
  const isFirefox = import.meta.env.BROWSER === "firefox";
  elements.storeLink.href = isFirefox
    ? "https://addons.mozilla.org/firefox/addon/screen-ocr-translator/"
    : "https://chromewebstore.google.com/detail/screen-ocr-translator/legljemohhhablgapleoakcepoofloae";
  elements.storeLink.textContent = isFirefox
    ? "Mozilla Add-ons"
    : "Chrome Web Store";
  fillOcrModelTiles(elements.ocrModelGrid, settings.ocr.providerId);
  fillSourceLanguageSelect(
    elements.sourceLangSelect,
    settings.ocr.sourceLang ?? "auto",
    settings.ocr.providerId,
  );
  fillProviderSelect(
    elements.translationProviderSelect,
    TRANSLATION_PROVIDERS,
    settings.translation.providerId,
  );
  fillTargetLanguageSelect(
    elements.targetLangSelect,
    settings.translation.targetLang,
    settings.translation.providerId,
  );

  elements.deeplApiKeyInput.value = settings.translation.deepl?.apiKey ?? "";
  elements.deeplPlanSelect.value = settings.translation.deepl?.plan ?? "free";
  elements.llmBaseUrlInput.value = settings.translation.llm?.baseUrl ?? "";
  elements.llmRemoveOriginHeaderInput.checked =
    settings.translation.llm?.removeOriginHeader === true;
  elements.llmApiKeyInput.value = settings.translation.llm?.apiKey ?? "";
  fillLlmModelSelect(
    elements.llmModelSelect,
    null,
    settings.translation.llm?.model ?? "",
  );
  // Older versions saved a checked box as unset.
  elements.llmDisableThinkingInput.checked =
    settings.translation.llm?.disableThinking ?? true;
  const savedTimeoutMs = settings.translation.llm?.timeoutMs;
  elements.llmTimeoutInput.value = savedTimeoutMs
    ? String(Math.round(savedTimeoutMs / 1000))
    : "";

  elements.ocrWebGpuInput.checked = settings.ocr.backend === "webgpu";
  // The engine probes WebGPU in its worker and falls back on its own; mirror
  // that result here so a software adapter is not advertised as acceleration.
  void getWebGpuAdapterStatus().then((adapterStatus) => {
    const available = adapterStatus === "available";
    elements.ocrWebGpuNote.hidden = available;
    elements.ocrWebGpuStatus.textContent =
      adapterStatus === "available"
        ? t("commonAvailable")
        : adapterStatus === "software"
          ? t("commonSoftwareOnly")
          : t("commonNotAvailable");
    elements.ocrWebGpuStatus.classList.toggle(
      "is-software",
      adapterStatus === "software",
    );
    elements.ocrWebGpuStatus.classList.toggle(
      "is-unavailable",
      adapterStatus === "unavailable",
    );
    elements.ocrWebGpuStatus.hidden = false;
    // A disabled checkbox is absent from FormData, so the next save also
    // clears a stale "webgpu" choice on a browser that can't run it.
    elements.ocrWebGpuInput.disabled = !available;
  });

  // Display mode lives under its own storage key, separate from Settings.
  elements.displayModeSelect.value = await getDisplayMode();
  const overlayModeField = elements.defaultOverlayModeSelect.closest("label");
  const syncOverlayModeField = () => {
    if (overlayModeField) {
      overlayModeField.hidden = elements.displayModeSelect.value !== "overlay";
    }
  };
  syncOverlayModeField();
  elements.displayModeSelect.addEventListener("change", () => {
    syncOverlayModeField();
    queueSave(() =>
      setDisplayMode(
        elements.displayModeSelect.value === "overlay" ? "overlay" : "panel",
      ),
    ).then(
      () => showStatus(t("commonSaved")),
      (error: unknown) => showSaveError(error),
    );
  });
  elements.defaultOverlayModeSelect.value = await getDefaultOverlayMode();
  elements.defaultOverlayModeSelect.addEventListener("change", () => {
    queueSave(() =>
      setDefaultOverlayMode(
        elements.defaultOverlayModeSelect.value === "original"
          ? "original"
          : "translation",
      ),
    ).then(
      () => showStatus(t("commonSaved")),
      (error: unknown) => showSaveError(error),
    );
  });
  elements.adjustSelectionInput.checked = await getAdjustSelection();
  elements.adjustSelectionInput.addEventListener("change", () => {
    queueSave(() =>
      setAdjustSelection(elements.adjustSelectionInput.checked),
    ).then(
      () => showStatus(t("commonSaved")),
      (error: unknown) => showSaveError(error),
    );
  });

  elements.imageHoverButtonInput.checked = await getImageHoverButton();
  elements.imageHoverButtonInput.addEventListener("change", () => {
    queueSave(() =>
      setImageHoverButton(elements.imageHoverButtonInput.checked),
    ).then(
      () => showStatus(t("commonSaved")),
      (error: unknown) => showSaveError(error),
    );
  });

  const showShortcut = (
    key: HTMLElement,
    shortcut: string | undefined,
  ): void => {
    key.classList.toggle("is-unset", !shortcut);
    if (!shortcut) {
      key.textContent = t("optionsShortcutNotSet");
      return;
    }
    key.replaceChildren(
      ...shortcut.split(" + ").flatMap((part, index) => {
        const cap = document.createElement("kbd");
        cap.textContent = part;
        if (index === 0) {
          return [cap];
        }
        const separator = document.createElement("span");
        separator.className = "shortcut-separator";
        separator.textContent = "+";
        return [separator, cap];
      }),
    );
  };
  const syncShortcuts = async (): Promise<void> => {
    try {
      const [selection, live, images] = await Promise.all([
        getStartSelectionShortcut(),
        getStartLiveSelectionShortcut(),
        getStartPageImagesShortcut(),
      ]);
      showShortcut(elements.shortcutKey, selection);
      showShortcut(elements.liveShortcutKey, live);
      showShortcut(elements.imagesShortcutKey, images);
      elements.shortcuts.hidden = false;
    } catch {
      elements.shortcuts.hidden = true;
    }
  };
  void syncShortcuts();
  // Shortcuts are edited on a browser page, so refresh them on return.
  window.addEventListener("focus", () => void syncShortcuts());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      void syncShortcuts();
    }
  });
  elements.shortcutEditButton.addEventListener("click", () => {
    openShortcutSettings().catch((error: unknown) => {
      console.error(
        "[Screen OCR Translator] Failed to open shortcut settings",
        error,
      );
      showStatus(t("optionsCouldNotOpenShortcutSettings"), { isError: true });
    });
  });

  const syncProviderSections = (): void => {
    const section =
      TRANSLATION_PROVIDER_SECTIONS[elements.translationProviderSelect.value];

    elements.googleProviderNote.hidden =
      elements.translationProviderSelect.value !== "google";
    elements.llmSettings.hidden = section !== "llm";
    elements.deeplSettings.hidden = section !== "deepl";
    if (section === "deepl") checkDeepLKeyStatus();
  };

  // Flag URL paste mistakes while the user is still on this page, instead of
  // at translate time. An empty field just means "not configured yet".
  const syncLlmUrlError = (): void => {
    const baseUrl = elements.llmBaseUrlInput.value.trim();
    const problem = baseUrl ? baseUrlProblem(baseUrl) : undefined;
    elements.llmUrlError.textContent = problem ?? "";
    elements.llmUrlError.hidden = !problem;
  };

  const checkDeepLKeyStatus = createDeepLKeyStatus(elements);
  syncProviderSections();
  syncLlmUrlError();
  elements.translationProviderSelect.addEventListener(
    "change",
    syncProviderSections,
  );
  elements.llmBaseUrlInput.addEventListener("change", syncLlmUrlError);
  elements.llmApiKeyToggle.addEventListener("click", () => {
    const isHidden = elements.llmApiKeyInput.type === "password";
    elements.llmApiKeyInput.type = isHidden ? "text" : "password";
    elements.llmApiKeyToggle.setAttribute(
      "aria-label",
      isHidden ? t("optionsHideApiKey") : t("optionsShowApiKey"),
    );
    elements.llmApiKeyToggle.setAttribute("aria-pressed", String(isHidden));
  });
  const saveSettings = async (): Promise<void> => {
    const formData = new FormData(elements.form);
    try {
      await queueSave(async () => {
        const nextSettings: Settings = {
          ocr: {
            providerId: String(formData.get("ocrProvider") ?? "paddle"),
            sourceLang: String(formData.get("sourceLang") ?? "auto"),
            backend: formData.get("ocrWebGpu") !== null ? "webgpu" : undefined,
          },
          translation: {
            providerId: String(formData.get("translationProvider") ?? "google"),
            targetLang: String(formData.get("targetLang") ?? "en"),
            llm: readLlmSettings(formData),
            deepl: {
              apiKey: String(formData.get("deeplApiKey") ?? "").trim() || undefined,
              plan: formData.get("deeplPlan") === "pro" ? "pro" : "free",
            },
          },
        };
        await settingsRepository.set(nextSettings);
        shownSettings = JSON.stringify(nextSettings);
      });
      showStatus(t("commonSaved"));
    } catch (error) {
      showSaveError(error);
    }
  };

  elements.translationProviderSelect.addEventListener("change", () => {
    const providerId = elements.translationProviderSelect.value;
    fillTargetLanguageSelect(
      elements.targetLangSelect,
      resolveTargetLanguage(
        elements.targetLangSelect.value,
        translationTargetLanguages(providerId),
      ),
      providerId,
    );
    refreshTargetPicker();
    void saveSettings();
  });

  replaceSelectWithOptionPicker(elements.translationProviderSelect, {
    icon: translationProviderIcon,
    title: (current) => t("panelTranslationProvider", current.label),
  });
  // Searchable language pickers replace the native selects, which stay hidden
  // as form value holders. Recreate each picker on change so its button and
  // selected item stay in sync.
  const refreshSourcePicker = mountSearchableLanguageSelect({
    select: elements.sourceLangSelect,
    specialEntries: [{ code: "auto", name: t("commonAuto") }],
    title: (name) => t("languageSourceTitle", name),
    onChange: () => void saveSettings(),
  });
  elements.ocrModelGrid.addEventListener("change", () => {
    const providerId = selectedOcrProvider(elements);
    // Keep the language when the new model can read it.
    const sourceLang = findOcrSourceLanguage(
      elements.sourceLangSelect.value,
      providerId,
    )
      ? elements.sourceLangSelect.value
      : "auto";
    fillSourceLanguageSelect(elements.sourceLangSelect, sourceLang, providerId);
    refreshSourcePicker();
    void saveSettings();
  });
  const refreshTargetPicker = mountSearchableLanguageSelect({
    select: elements.targetLangSelect,
    onChange: () => void saveSettings(),
  });
  for (const input of [elements.deeplApiKeyInput, elements.deeplPlanSelect]) {
    input.addEventListener("change", checkDeepLKeyStatus);
  }
  for (const input of [
    elements.deeplApiKeyInput,
    elements.deeplPlanSelect,
    elements.ocrWebGpuInput,
    elements.llmBaseUrlInput,
    elements.llmRemoveOriginHeaderInput,
    elements.llmApiKeyInput,
    elements.llmModelSelect,
    elements.llmDisableThinkingInput,
    elements.llmTimeoutInput,
  ]) {
    input.addEventListener("change", () => {
      void saveSettings();
    });
  }
  elements.llmFetchModelsButton.addEventListener("click", () => {
    void loadLlmModels(elements);
  });
  elements.llmTestConnectionButton.addEventListener("click", () => {
    void testConnection(elements);
  });
}

function queueSave(save: () => Promise<void>): Promise<void> {
  pendingSave = pendingSave.catch(() => {}).then(save);
  return pendingSave;
}

function mountSearchableLanguageSelect(args: {
  select: HTMLSelectElement;
  specialEntries?: Array<{ code: string; name: string }>;
  title?: (name: string) => string;
  onChange(): void;
}): () => void {
  const { select } = args;
  select.hidden = true;
  let current: LanguagePill | undefined;

  const mount = (): void => {
    const previous = current;
    previous?.dispose();
    const pill = createLanguagePill({
      target: select.value,
      languages: Array.from(select.options, (option) => option.value),
      specialEntries: args.specialEntries,
      title: args.title,
      onChange: (code) => {
        select.value = code;
        mount();
        args.onChange();
      },
    });
    if (previous) {
      previous.element.replaceWith(pill.element);
    } else {
      select.after(pill.element);
    }
    current = pill;
  };

  mount();
  return mount;
}

// Ask the endpoint for its model list and turn the model dropdown into real
// choices. Reads the URL/key inputs live, so it works before they are saved.
async function loadLlmModels(elements: OptionsElements): Promise<void> {
  const baseUrl = elements.llmBaseUrlInput.value.trim();
  if (!baseUrl) {
    elements.llmModelsStatus.textContent = t("optionsSetEndpointFirst");
    elements.llmModelsStatus.classList.add("is-error");
    return;
  }

  elements.llmFetchModelsButton.disabled = true;
  elements.llmModelsStatus.textContent = t("optionsFetchingModels");
  elements.llmModelsStatus.classList.remove("is-error", "is-success");
  try {
    const models = await fetchAvailableModels({
      baseUrl,
      apiKey: elements.llmApiKeyInput.value.trim() || undefined,
      removeOriginHeader: elements.llmRemoveOriginHeaderInput.checked,
    });
    fillLlmModelSelect(
      elements.llmModelSelect,
      models,
      elements.llmModelSelect.value,
    );
    elements.llmModelsStatus.textContent =
      models.length === 0
        ? t("optionsNoModels")
        : models.length === 1
          ? t("optionsOneModelFound")
          : t("optionsModelsFound", String(models.length));
    if (models.length > 0) {
      elements.llmModelsStatus.classList.add("is-success");
    }
  } catch (error) {
    elements.llmModelsStatus.textContent =
      error instanceof Error ? error.message : String(error);
    elements.llmModelsStatus.classList.add("is-error");
  } finally {
    elements.llmFetchModelsButton.disabled = false;
  }
}

async function testConnection(elements: OptionsElements): Promise<void> {
  const llm = readLlmSettings(new FormData(elements.form));

  elements.llmTestConnectionButton.disabled = true;
  elements.llmModelsStatus.textContent = t("optionsTestingConnection");
  elements.llmModelsStatus.classList.remove("is-error", "is-success");
  try {
    await testLlmConnection({
      baseUrl: llm.baseUrl ?? "",
      apiKey: llm.apiKey,
      model: llm.model,
      removeOriginHeader: llm.removeOriginHeader,
      disableThinking: llm.disableThinking,
      timeoutMs: llm.timeoutMs,
    });
    elements.llmModelsStatus.textContent = t("commonConnected");
    elements.llmModelsStatus.classList.add("is-success");
  } catch (error) {
    elements.llmModelsStatus.textContent =
      error instanceof Error ? error.message : String(error);
    elements.llmModelsStatus.classList.add("is-error");
  } finally {
    elements.llmTestConnectionButton.disabled = false;
  }
}

// Check each key and plan once, so the user sees whether the key works.
function createDeepLKeyStatus(elements: OptionsElements): () => void {
  const status = elements.deeplKeyStatus;
  let checkedFor: string | undefined;
  let requestId = 0;

  const show = (message: string, state: "is-error" | "is-success"): void => {
    status.textContent = message;
    status.classList.remove("is-error", "is-success");
    status.classList.add(state);
    status.hidden = false;
  };
  const reset = (): void => {
    requestId++;
    checkedFor = undefined;
    status.hidden = true;
  };

  const check = (): void => {
    const apiKey = elements.deeplApiKeyInput.value.trim();
    const plan = elements.deeplPlanSelect.value === "pro" ? "pro" : "free";
    const checkKey = `${plan}\n${apiKey}`;
    if (!apiKey) {
      reset();
      return;
    }
    if (checkKey === checkedFor) return;
    checkedFor = checkKey;
    const id = ++requestId;
    status.hidden = true;
    checkDeepLKey({ apiKey, plan }).then(
      () => {
        if (id === requestId) show(t("commonConnected"), "is-success");
      },
      (error: unknown) => {
        if (id !== requestId) return;
        // Retry on the next change even when the key is unchanged.
        checkedFor = undefined;
        show(error instanceof Error ? error.message : String(error), "is-error");
      },
    );
  };
  // Hide the old result while the key is edited. Blur re-checks it even when
  // the edit restored the old value, which fires no change event.
  elements.deeplApiKeyInput.addEventListener("input", reset);
  elements.deeplApiKeyInput.addEventListener("blur", check);
  return check;
}

/** Rebuild the model dropdown without silently changing the saved choice. */
function fillLlmModelSelect(
  select: HTMLSelectElement,
  models: string[] | null,
  selected: string,
): void {
  select.textContent = "";

  if (!selected) {
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = t("commonNotSet");
    placeholder.selected = true;
    select.append(placeholder);
  } else if (!models?.includes(selected)) {
    const current = document.createElement("option");
    current.value = selected;
    current.textContent = models
      ? t("optionsModelNotFound", selected)
      : selected;
    current.selected = true;
    select.append(current);
  }

  for (const model of models ?? []) {
    const option = document.createElement("option");
    option.value = model;
    option.textContent = model;
    option.selected = model === selected;
    select.append(option);
  }
}

function readLlmSettings(
  formData: FormData,
): NonNullable<Settings["translation"]["llm"]> {
  const baseUrl = String(formData.get("llmBaseUrl") ?? "").trim();
  const apiKey = String(formData.get("llmApiKey") ?? "").trim();
  const model = String(formData.get("llmModel") ?? "").trim();
  // Unchecked checkboxes are absent from FormData.
  const disableThinking = formData.get("llmDisableThinking") !== null;
  const removeOriginHeader = formData.get("llmRemoveOriginHeader") !== null;
  // Empty or invalid means "use the provider default" and stays unset.
  const timeoutSeconds = Number(String(formData.get("llmTimeout") ?? "").trim());
  const timeoutMs =
    Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
      ? Math.round(timeoutSeconds * 1000)
      : undefined;

  return {
    baseUrl: baseUrl || undefined,
    apiKey: apiKey || undefined,
    model: model || undefined,
    removeOriginHeader: removeOriginHeader || undefined,
    // Always saved, because unset means true for older settings.
    disableThinking,
    timeoutMs,
  };
}

// What each OCR model is for and which scripts it reads, shown on its tile.
const OCR_MODEL_TILE_TEXT: Record<string, { purpose: string; scripts: string }> = {
  paddle: {
    purpose: "optionsOcrModelStandardPurpose",
    scripts: "optionsOcrModelStandardScripts",
  },
  "paddle-manga": {
    purpose: "optionsOcrModelMangaPurpose",
    scripts: "optionsOcrModelMangaScripts",
  },
};

function fillOcrModelTiles(container: HTMLElement, selectedId: string): void {
  const checkedId = OCR_PROVIDERS.some(({ id }) => id === selectedId)
    ? selectedId
    : OCR_PROVIDERS[0].id;
  container.replaceChildren(
    ...OCR_PROVIDERS.map(({ id }) => {
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "ocrProvider";
      input.value = id;
      input.checked = id === checkedId;

      const name = document.createElement("span");
      name.className = "ocr-model-name";
      name.textContent = ocrProviderLabel(id);
      const head = document.createElement("span");
      head.className = "ocr-model-head";
      head.append(input, name);

      const text = OCR_MODEL_TILE_TEXT[id];
      const purpose = document.createElement("span");
      purpose.className = "ocr-model-purpose";
      purpose.textContent = text ? t(text.purpose) : "";
      const scripts = document.createElement("span");
      scripts.className = "ocr-model-chip";
      scripts.textContent = text ? t(text.scripts) : "";

      const tile = document.createElement("label");
      tile.className = "ocr-model-tile";
      tile.append(head, purpose, scripts);
      return tile;
    }),
  );
}

function selectedOcrProvider(elements: OptionsElements): string {
  return (
    elements.ocrModelGrid.querySelector<HTMLInputElement>("input:checked")
      ?.value ?? OCR_PROVIDERS[0].id
  );
}

function fillProviderSelect(
  select: HTMLSelectElement,
  providers: ReadonlyArray<{
    id: string;
    disabled?: boolean;
  }>,
  selectedProviderId: string,
): void {
  for (const provider of providers) {
    const option = document.createElement("option");
    option.value = provider.id;
    option.textContent = translationProviderLabel(provider.id);
    option.disabled = provider.disabled === true;
    option.selected = provider.id === selectedProviderId;
    select.append(option);
  }
}

function fillSourceLanguageSelect(
  select: HTMLSelectElement,
  selectedLang: string,
  ocrProviderId: string,
): void {
  const languages = ocrSourceLanguagesForProvider(ocrProviderId).filter(
    ({ id }) => id !== "auto",
  )
    .map(({ id }) => ({ code: id, name: languageName(id) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  languages.unshift({ code: "auto", name: t("commonAuto") });
  if (!languages.some(({ code }) => code === selectedLang)) {
    languages.unshift({
      code: selectedLang,
      name: t("commonCurrentValue", selectedLang),
    });
  }

  select.replaceChildren(
    ...languages.map(({ code, name }) => {
      const option = document.createElement("option");
      option.value = code;
      option.textContent = name;
      option.selected = code === selectedLang;
      return option;
    }),
  );
}

function fillTargetLanguageSelect(
  select: HTMLSelectElement,
  selectedLang: string,
  providerId: string,
): void {
  select.replaceChildren();
  let hasSelectedLanguage = false;

  for (const language of getTargetLanguages(providerId)) {
    const option = document.createElement("option");
    option.value = language.code;
    option.textContent = `${language.name} (${language.code})`;
    option.selected = language.code === selectedLang;
    hasSelectedLanguage ||= option.selected;
    select.append(option);
  }

  if (!hasSelectedLanguage) {
    const option = document.createElement("option");
    option.value = selectedLang;
    option.textContent = t("commonCurrentValue", selectedLang);
    option.selected = true;
    select.prepend(option);
  }
}

function getTargetLanguages(
  providerId: string,
): Array<{ code: string; name: string }> {
  const languages = new Map<string, string>();
  const displayNames = new Intl.DisplayNames([uiLanguage()], {
    type: "language",
  });
  for (const code of translationTargetLanguages(providerId)) {
    languages.set(code, languages.get(code) ?? displayNames.of(code) ?? code);
  }

  return [...languages]
    .map(([code, name]) => ({ code, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function showSaveError(error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  showStatus(t("optionsSaveFailed", detail), { isError: true });
}

function showStatus(
  message: string,
  { isError = false }: { isError?: boolean } = {},
): void {
  const status = app.querySelector<HTMLElement>("[role='status']");

  if (!status) {
    return;
  }

  status.textContent = message;
  status.classList.toggle("is-error", isError);
  if (statusTimeout !== undefined) {
    clearTimeout(statusTimeout);
    statusTimeout = undefined;
  }
  // Errors stay visible until the next save attempt replaces them.
  if (!isError) {
    statusTimeout = window.setTimeout(() => {
      status.textContent = "";
      statusTimeout = undefined;
    }, 2000);
  }
}

function getOptionsRoot(): HTMLElement {
  const root = document.querySelector<HTMLElement>("#app");

  if (!root) {
    throw new Error("Options root element was not found.");
  }

  return root;
}

type OptionsElements = ReturnType<typeof getOptionsElements>;

function getOptionsElements(): {
  form: HTMLFormElement;
  versionText: HTMLAnchorElement;
  storeLink: HTMLAnchorElement;
  translationProviderSelect: HTMLSelectElement;
  googleProviderNote: HTMLElement;
  ocrModelGrid: HTMLElement;
  sourceLangSelect: HTMLSelectElement;
  targetLangSelect: HTMLSelectElement;
  displayModeSelect: HTMLSelectElement;
  uiLocaleSelect: HTMLSelectElement;
  defaultOverlayModeSelect: HTMLSelectElement;
  adjustSelectionInput: HTMLInputElement;
  imageHoverButtonInput: HTMLInputElement;
  ocrWebGpuInput: HTMLInputElement;
  ocrWebGpuNote: HTMLElement;
  ocrWebGpuStatus: HTMLElement;
  shortcuts: HTMLElement;
  shortcutKey: HTMLElement;
  shortcutEditButton: HTMLButtonElement;
  liveShortcutKey: HTMLElement;
  imagesShortcutKey: HTMLElement;
  deeplSettings: HTMLFieldSetElement;
  deeplApiKeyInput: HTMLInputElement;
  deeplPlanSelect: HTMLSelectElement;
  deeplKeyStatus: HTMLElement;
  llmSettings: HTMLFieldSetElement;
  llmBaseUrlInput: HTMLInputElement;
  llmRemoveOriginHeaderInput: HTMLInputElement;
  llmUrlError: HTMLElement;
  llmApiKeyInput: HTMLInputElement;
  llmApiKeyToggle: HTMLButtonElement;
  llmModelSelect: HTMLSelectElement;
  llmFetchModelsButton: HTMLButtonElement;
  llmTestConnectionButton: HTMLButtonElement;
  llmModelsStatus: HTMLElement;
  llmDisableThinkingInput: HTMLInputElement;
  llmTimeoutInput: HTMLInputElement;
} {
  const form = app.querySelector<HTMLFormElement>("form");
  const versionText = app.querySelector<HTMLAnchorElement>(".about-version");
  const storeLink = app.querySelector<HTMLAnchorElement>(".about-store-link");
  const translationProviderSelect = app.querySelector<HTMLSelectElement>(
    "select[name='translationProvider']",
  );
  const googleProviderNote = app.querySelector<HTMLElement>(
    ".google-provider-note",
  );
  const ocrModelGrid = app.querySelector<HTMLElement>(".ocr-model-grid");
  const sourceLangSelect = app.querySelector<HTMLSelectElement>(
    "select[name='sourceLang']",
  );
  const targetLangSelect = app.querySelector<HTMLSelectElement>(
    "select[name='targetLang']",
  );
  const displayModeSelect = app.querySelector<HTMLSelectElement>(
    "select[name='displayMode']",
  );
  const uiLocaleSelect = app.querySelector<HTMLSelectElement>(
    "select[name='uiLocale']",
  );
  const defaultOverlayModeSelect = app.querySelector<HTMLSelectElement>(
    "select[name='defaultOverlayMode']",
  );
  const adjustSelectionInput = app.querySelector<HTMLInputElement>(
    "input[name='adjustSelection']",
  );
  const imageHoverButtonInput = app.querySelector<HTMLInputElement>(
    "input[name='imageHoverButton']",
  );
  const ocrWebGpuInput = app.querySelector<HTMLInputElement>(
    "input[name='ocrWebGpu']",
  );
  const ocrWebGpuNote = app.querySelector<HTMLElement>(".ocr-webgpu-note");
  const ocrWebGpuStatus = app.querySelector<HTMLElement>(".ocr-webgpu-status");
  const shortcuts = app.querySelector<HTMLElement>(".settings-shortcuts");
  const shortcutKey = app.querySelector<HTMLElement>(
    ".selection-shortcut .shortcut-key",
  );
  const shortcutEditButton = app.querySelector<HTMLButtonElement>(
    ".shortcut-edit",
  );
  const liveShortcutKey = app.querySelector<HTMLElement>(
    ".live-shortcut .shortcut-key",
  );
  const imagesShortcutKey = app.querySelector<HTMLElement>(
    ".images-shortcut .shortcut-key",
  );
  const deeplSettings = app.querySelector<HTMLFieldSetElement>(".deepl-settings");
  const deeplApiKeyInput = app.querySelector<HTMLInputElement>(
    "input[name='deeplApiKey']",
  );
  const deeplPlanSelect = app.querySelector<HTMLSelectElement>(
    "select[name='deeplPlan']",
  );
  const deeplKeyStatus = app.querySelector<HTMLElement>(".deepl-key-status");
  const llmSettings = app.querySelector<HTMLFieldSetElement>(".llm-settings");
  const llmBaseUrlInput = app.querySelector<HTMLInputElement>(
    "input[name='llmBaseUrl']",
  );
  const llmRemoveOriginHeaderInput = app.querySelector<HTMLInputElement>(
    "input[name='llmRemoveOriginHeader']",
  );
  const llmUrlError = app.querySelector<HTMLElement>(".llm-url-error");
  const llmApiKeyInput = app.querySelector<HTMLInputElement>(
    "input[name='llmApiKey']",
  );
  const llmApiKeyToggle = app.querySelector<HTMLButtonElement>(
    ".llm-api-key-toggle",
  );
  const llmModelSelect = app.querySelector<HTMLSelectElement>(
    "select[name='llmModel']",
  );
  const llmFetchModelsButton = app.querySelector<HTMLButtonElement>(
    ".llm-fetch-models",
  );
  const llmTestConnectionButton = app.querySelector<HTMLButtonElement>(
    ".llm-test-connection",
  );
  const llmModelsStatus = app.querySelector<HTMLElement>(".llm-models-status");
  const llmDisableThinkingInput = app.querySelector<HTMLInputElement>(
    "input[name='llmDisableThinking']",
  );
  const llmTimeoutInput = app.querySelector<HTMLInputElement>(
    "input[name='llmTimeout']",
  );

  if (
    !form ||
    !versionText ||
    !storeLink ||
    !translationProviderSelect ||
    !googleProviderNote ||
    !ocrModelGrid ||
    !sourceLangSelect ||
    !targetLangSelect ||
    !displayModeSelect ||
    !uiLocaleSelect ||
    !defaultOverlayModeSelect ||
    !adjustSelectionInput ||
    !imageHoverButtonInput ||
    !ocrWebGpuInput ||
    !ocrWebGpuNote ||
    !ocrWebGpuStatus ||
    !shortcuts ||
    !shortcutKey ||
    !shortcutEditButton ||
    !liveShortcutKey ||
    !imagesShortcutKey ||
    !deeplSettings ||
    !deeplApiKeyInput ||
    !deeplPlanSelect ||
    !deeplKeyStatus ||
    !llmSettings ||
    !llmBaseUrlInput ||
    !llmRemoveOriginHeaderInput ||
    !llmUrlError ||
    !llmApiKeyInput ||
    !llmApiKeyToggle ||
    !llmModelSelect ||
    !llmFetchModelsButton ||
    !llmTestConnectionButton ||
    !llmModelsStatus ||
    !llmDisableThinkingInput ||
    !llmTimeoutInput
  ) {
    throw new Error("Options form was not found.");
  }

  return {
    form,
    versionText,
    storeLink,
    translationProviderSelect,
    googleProviderNote,
    ocrModelGrid,
    sourceLangSelect,
    targetLangSelect,
    displayModeSelect,
    uiLocaleSelect,
    defaultOverlayModeSelect,
    adjustSelectionInput,
    imageHoverButtonInput,
    ocrWebGpuInput,
    ocrWebGpuNote,
    ocrWebGpuStatus,
    shortcuts,
    shortcutKey,
    shortcutEditButton,
    liveShortcutKey,
    imagesShortcutKey,
    deeplSettings,
    deeplApiKeyInput,
    deeplPlanSelect,
    deeplKeyStatus,
    llmSettings,
    llmBaseUrlInput,
    llmRemoveOriginHeaderInput,
    llmUrlError,
    llmApiKeyInput,
    llmApiKeyToggle,
    llmModelSelect,
    llmFetchModelsButton,
    llmTestConnectionButton,
    llmModelsStatus,
    llmDisableThinkingInput,
    llmTimeoutInput,
  };
}
