import { describe, expect, it, vi } from "vitest";
import { createImageTabs, siteOf, type ImageTabsApi } from "./image-tabs";

function setup(urls: Record<number, string>) {
  let saved: Record<string, unknown> = {};
  const sendMessage = vi.fn(async () => undefined);
  const api: ImageTabsApi = {
    storage: {
      get: async (key) => ({ [key]: saved[key] }),
      set: async (items) => {
        saved = { ...saved, ...structuredClone(items) };
      },
    },
    tabs: {
      get: async (tabId) => ({ url: urls[tabId] }),
      sendMessage,
    },
  };
  return { tabs: createImageTabs(api), sendMessage, urls };
}

describe("siteOf", () => {
  it("keeps the host and port", () => {
    expect(siteOf("https://site.example.com/ch/2?p=1")).toBe("site.example.com");
    expect(siteOf("http://localhost:3000/")).toBe("localhost:3000");
    expect(siteOf("file:///home/a.html")).toBe("");
    expect(siteOf("not a url")).toBeUndefined();
  });
});

describe("image tabs", () => {
  it("turns a tab on and starts the translation in its top frame", async () => {
    const { tabs, sendMessage } = setup({ 7: "https://site.example.com/ch/1" });

    await tabs.set(7, true);

    expect(sendMessage).toHaveBeenCalledWith(
      7,
      { type: "START_PAGE_IMAGES" },
      { frameId: 0 },
    );
    expect(await tabs.isOn(7, "https://site.example.com/ch/2")).toBe(true);
    expect(await tabs.isOn(8, "https://site.example.com/ch/2")).toBe(false);
  });

  it("stays off after the tab leaves the site, even back on it", async () => {
    const { tabs } = setup({ 7: "https://site.example.com/ch/1" });
    await tabs.set(7, true);

    expect(await tabs.isOn(7, "https://news.example.org/")).toBe(false);
    expect(await tabs.isOn(7, "https://site.example.com/ch/1")).toBe(false);
  });

  it("asks the tab for its address when none is given", async () => {
    const { tabs, urls } = setup({ 7: "https://site.example.com/ch/1" });
    await tabs.set(7, true);

    expect(await tabs.isOn(7)).toBe(true);
    urls[7] = "https://other.example.net/";
    expect(await tabs.isOn(7)).toBe(false);
  });

  it("turns a tab off and stops the translation", async () => {
    const { tabs, sendMessage } = setup({ 7: "https://site.example.com/" });
    await tabs.set(7, true);

    await tabs.set(7, false);

    expect(sendMessage).toHaveBeenLastCalledWith(
      7,
      { type: "STOP_PAGE_IMAGES" },
      { frameId: 0 },
    );
    expect(await tabs.isOn(7, "https://site.example.com/")).toBe(false);
  });

  it("stays off when the page cannot start it", async () => {
    const { tabs, sendMessage } = setup({ 7: "https://site.example.com/" });
    sendMessage.mockRejectedValueOnce(new Error("Receiving end does not exist."));

    await expect(tabs.set(7, true)).rejects.toThrow("Receiving end");
    expect(await tabs.isOn(7, "https://site.example.com/")).toBe(false);
  });

  it("toggles a tab", async () => {
    const { tabs } = setup({ 7: "https://site.example.com/" });

    await tabs.toggle(7);
    expect(await tabs.isOn(7, "https://site.example.com/")).toBe(true);
    await tabs.toggle(7);
    expect(await tabs.isOn(7, "https://site.example.com/")).toBe(false);
  });
});
