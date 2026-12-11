import { describe, expect, it, vi } from "vitest";
import { startToolbarMark, type ToolbarMarkApi } from "./badge";

type UpdatedListener = (tabId: number, changeInfo: { status?: string }) => void;

// Lets the promise chains started by a listener finish.
const flush = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

// `pages` is what each tab's page answers; a tab not in it has no content script.
function setup(pages: Record<number, boolean> = {}) {
  const updated: UpdatedListener[] = [];
  const sendMessage = vi.fn(async (tabId: number) => {
    if (!(tabId in pages)) {
      throw new Error("Could not establish connection.");
    }
    return pages[tabId];
  });
  const api = {
    tabs: {
      sendMessage,
      onUpdated: { addListener: (listener: UpdatedListener) => updated.push(listener) },
    },
    action: {
      setBadgeText: vi.fn(async (_details: { text: string; tabId: number }) => {}),
      setBadgeBackgroundColor: vi.fn(async (_details: { color: string }) => {}),
      setBadgeTextColor: vi.fn(async (_details: { color: string }) => {}),
    },
  } satisfies ToolbarMarkApi;
  const setMark = startToolbarMark(api);
  const loaded = async (tabId: number, status = "complete") => {
    updated[0](tabId, { status });
    await flush();
  };
  return { api, setMark, loaded, sendMessage };
}

describe("toolbar mark", () => {
  it("colors the mark once at startup", () => {
    const { api } = setup();

    expect(api.action.setBadgeBackgroundColor).toHaveBeenCalledWith({ color: "#3e7bd6" });
    expect(api.action.setBadgeTextColor).toHaveBeenCalledWith({ color: "#ffffff" });
    expect(api.action.setBadgeText).not.toHaveBeenCalled();
  });

  it("shows and clears the mark of the tab it is given", async () => {
    const { api, setMark } = setup();

    await setMark(7, true);
    await setMark(7, false);
    await setMark(undefined, true);

    expect(api.action.setBadgeText.mock.calls).toEqual([
      [{ tabId: 7, text: "ON" }],
      [{ tabId: 7, text: "" }],
    ]);
  });

  it("does not fail when the tab is gone", async () => {
    const { api, setMark } = setup();
    api.action.setBadgeText.mockRejectedValueOnce(new Error("No tab with id: 7."));

    await expect(setMark(7, false)).resolves.toBeUndefined();
  });

  it("asks the page again after it loads, since the browser cleared the mark", async () => {
    const { api, loaded, sendMessage } = setup({ 7: true, 8: false });

    await loaded(7);
    await loaded(8);
    // A page with no content script has nothing running.
    await loaded(9);

    expect(sendMessage).toHaveBeenCalledWith(7, { type: "GET_TOOLBAR_MARK" }, { frameId: 0 });
    expect(api.action.setBadgeText.mock.calls).toEqual([[{ tabId: 7, text: "ON" }]]);
  });

  it("waits until the page has finished loading", async () => {
    const { loaded, sendMessage } = setup({ 7: true });

    await loaded(7, "loading");

    expect(sendMessage).not.toHaveBeenCalled();
  });
});
