import type { ContentMessage } from "../shared/messages";

// The "ON" mark on the toolbar icon of a tab whose page runs live translation
// or translates its images. The page says when that starts and stops.
//
// Chrome and Firefox clear a tab's mark on every navigation, even a hash
// change, and fire `status: "complete"` after it. So the page is asked again
// then. Nothing is stored here: a page with no content script never answers,
// and the browser drops the mark of a closed tab.

// "ON" reads the same in every language; a browser cuts off text over four
// characters. White text, since Firefox picks black on this blue.
const MARK = "ON";
const MARK_COLOR = "#3e7bd6";
const MARK_TEXT_COLOR = "#ffffff";

export interface ToolbarMarkApi {
  tabs: {
    sendMessage(
      tabId: number,
      message: ContentMessage,
      options: { frameId: number },
    ): Promise<unknown>;
    onUpdated: {
      addListener(
        listener: (tabId: number, changeInfo: { status?: string }) => void,
      ): void;
    };
  };
  action: {
    setBadgeText(details: { text: string; tabId: number }): Promise<void>;
    setBadgeBackgroundColor(details: { color: string }): Promise<void>;
    setBadgeTextColor(details: { color: string }): Promise<void>;
  };
}

/** Shows or clears the mark of one tab. */
export type SetToolbarMark = (
  tabId: number | undefined,
  on: boolean,
) => Promise<void>;

/** Colors the mark and registers its listener. Call it once, at startup. */
export function startToolbarMark(api: ToolbarMarkApi): SetToolbarMark {
  // The colors are global and the tabs inherit them. The text is always set
  // per tab, since a global one would show on every tab.
  void api.action.setBadgeBackgroundColor({ color: MARK_COLOR }).catch(() => {});
  void api.action.setBadgeTextColor({ color: MARK_TEXT_COLOR }).catch(() => {});

  const setMark: SetToolbarMark = async (tabId, on) => {
    if (tabId === undefined) {
      return;
    }
    // The tab may have closed in the meantime.
    await api.action
      .setBadgeText({ tabId, text: on ? MARK : "" })
      .catch(() => {});
  };

  api.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.status !== "complete") {
      return;
    }
    // The browser has already cleared the mark, so only "on" needs drawing.
    void api.tabs
      .sendMessage(tabId, { type: "GET_TOOLBAR_MARK" }, { frameId: 0 })
      .then((on) => (on === true ? setMark(tabId, true) : undefined))
      .catch(() => {});
  });

  return setMark;
}
