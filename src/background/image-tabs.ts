import type { ContentMessage } from "../shared/messages";

// Tabs that translate their images automatically, each with the site it was
// turned on for. It stays on while the tab moves between pages of that site,
// and goes off when the tab leaves it. Session storage keeps the list while the
// background sleeps and drops it when the browser closes. Tab ids are not
// reused until then, so a closed tab's entry does no harm.
const STORAGE_KEY = "autoImageTabs";

type Sites = Record<string, string>;

export interface ImageTabsApi {
  storage: {
    get(key: string): Promise<Record<string, unknown>>;
    set(items: Record<string, unknown>): Promise<void>;
  };
  tabs: {
    get(tabId: number): Promise<{ url?: string }>;
    sendMessage(
      tabId: number,
      message: ContentMessage,
      options: { frameId: number },
    ): Promise<unknown>;
  };
}

export interface ImageTabs {
  /** Whether the tab is on, and still on the site it was turned on for. A tab
   * found on another site is turned off. Without `url`, the tab's address. */
  isOn(tabId: number, url?: string): Promise<boolean>;
  /** Turns the tab on or off, and starts or stops the translation in it. */
  set(tabId: number, enabled: boolean): Promise<void>;
  toggle(tabId: number): Promise<void>;
}

// The site of a page: its host name and port. Local files share one empty site.
export function siteOf(url: string | undefined): string | undefined {
  if (!url) {
    return undefined;
  }
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

export function createImageTabs(api: ImageTabsApi): ImageTabs {
  // Writes run one after another, so two quick changes do not undo each other.
  let writes: Promise<void> = Promise.resolve();
  const read = async (): Promise<Sites> => {
    const saved = (await api.storage.get(STORAGE_KEY))[STORAGE_KEY];
    return typeof saved === "object" && saved !== null ? (saved as Sites) : {};
  };
  const update = (change: (sites: Sites) => void): Promise<void> => {
    writes = writes
      .catch(() => {})
      .then(async () => {
        const sites = await read();
        change(sites);
        await api.storage.set({ [STORAGE_KEY]: sites });
      });
    return writes;
  };
  const siteFor = async (tabId: number): Promise<string | undefined> => {
    await writes.catch(() => {});
    return (await read())[tabId];
  };
  const send = (tabId: number, type: "START_PAGE_IMAGES" | "STOP_PAGE_IMAGES") =>
    api.tabs.sendMessage(tabId, { type }, { frameId: 0 });

  const set = async (tabId: number, enabled: boolean): Promise<void> => {
    if (!enabled) {
      await update((sites) => {
        delete sites[tabId];
      });
      // The page may be gone or may not run the content script.
      await send(tabId, "STOP_PAGE_IMAGES").catch(() => {});
      return;
    }
    const { url } = await api.tabs.get(tabId);
    await update((sites) => {
      sites[tabId] = siteOf(url) ?? "";
    });
    try {
      await send(tabId, "START_PAGE_IMAGES");
    } catch (error) {
      // Nothing runs on this page, so it is not on either.
      await update((sites) => {
        delete sites[tabId];
      });
      throw error;
    }
  };

  return {
    async isOn(tabId, url) {
      const site = await siteFor(tabId);
      if (site === undefined) {
        return false;
      }
      const address = url ?? (await api.tabs.get(tabId)).url;
      if (site === (siteOf(address) ?? "")) {
        return true;
      }
      // The tab left the site, so a later return does not turn it back on.
      await update((sites) => {
        delete sites[tabId];
      });
      return false;
    },
    set,
    async toggle(tabId) {
      await set(tabId, (await siteFor(tabId)) === undefined);
    },
  };
}
