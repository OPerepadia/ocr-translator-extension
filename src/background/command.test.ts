import { describe, expect, it, vi } from "vitest";
import {
  START_LIVE_SELECTION_COMMAND,
  START_PAGE_IMAGES_COMMAND,
  START_SELECTION_COMMAND,
} from "../shared/commands";
import { startKeyboardCommand, type CommandApi } from "./command";

describe("keyboard command", () => {
  it("skips registration when commands are unavailable on Firefox Android", () => {
    const api: CommandApi = {
      tabs: {
        query: vi.fn(),
        sendMessage: vi.fn(),
      },
    };

    expect(() => startKeyboardCommand(api)).not.toThrow();
  });

  it("starts selection immediately in the active tab", async () => {
    let onCommand: ((command: string) => void) | undefined;
    const sendMessage = vi.fn(async () => undefined);
    const api = {
      commands: {
        onCommand: {
          addListener: (listener: (command: string) => void) => {
            onCommand = listener;
          },
        },
      },
      tabs: {
        query: vi.fn(async () => [{ id: 7 }]),
        sendMessage,
      },
    } as unknown as CommandApi;

    startKeyboardCommand(api);
    onCommand?.(START_SELECTION_COMMAND);

    await vi.waitFor(() => {
      expect(sendMessage).toHaveBeenCalledWith(
        7,
        { type: "START_SELECTION" },
        { frameId: 0 },
      );
    });
  });

  it("starts live selection in the top frame of the active tab", async () => {
    let onCommand: ((command: string) => void) | undefined;
    const sendMessage = vi.fn(async () => undefined);
    const api = {
      commands: {
        onCommand: {
          addListener: (listener: (command: string) => void) => {
            onCommand = listener;
          },
        },
      },
      tabs: {
        query: vi.fn(async () => [{ id: 7 }]),
        sendMessage,
      },
    } as unknown as CommandApi;

    startKeyboardCommand(api);
    onCommand?.(START_LIVE_SELECTION_COMMAND);

    await vi.waitFor(() => {
      expect(sendMessage).toHaveBeenCalledWith(
        7,
        { type: "START_LIVE_SELECTION" },
        { frameId: 0 },
      );
    });
  });

  it("turns Translate all images on or off in the active tab", async () => {
    let onCommand: ((command: string) => void) | undefined;
    const sendMessage = vi.fn(async () => undefined);
    const toggleImages = vi.fn(async () => {});
    const api = {
      commands: {
        onCommand: {
          addListener: (listener: (command: string) => void) => {
            onCommand = listener;
          },
        },
      },
      tabs: {
        query: vi.fn(async () => [{ id: 7 }]),
        sendMessage,
      },
    } as unknown as CommandApi;

    startKeyboardCommand(api, { toggleImages });
    onCommand?.(START_PAGE_IMAGES_COMMAND);

    await vi.waitFor(() => expect(toggleImages).toHaveBeenCalledWith(7));
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("ignores other commands and tabs without an id", async () => {
    let onCommand: ((command: string) => void) | undefined;
    const sendMessage = vi.fn(async () => undefined);
    const query = vi.fn(async () => [{}]);
    const api = {
      commands: {
        onCommand: {
          addListener: (listener: (command: string) => void) => {
            onCommand = listener;
          },
        },
      },
      tabs: { query, sendMessage },
    } as unknown as CommandApi;

    startKeyboardCommand(api);
    onCommand?.("another-command");
    onCommand?.("toString");
    expect(query).not.toHaveBeenCalled();

    onCommand?.(START_SELECTION_COMMAND);
    await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
