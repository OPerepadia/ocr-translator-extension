import { browser } from "wxt/browser";
import {
  START_LIVE_SELECTION_COMMAND,
  START_PAGE_IMAGES_COMMAND,
  START_SELECTION_COMMAND,
} from "../shared/commands";
import type { SendToContent } from "../shared/messages";

export type CommandApi = {
  commands?: {
    onCommand?: Pick<typeof browser.commands.onCommand, "addListener">;
  };
  tabs: Pick<typeof browser.tabs, "query"> & { sendMessage: SendToContent };
};

const COMMAND_MESSAGES = {
  [START_SELECTION_COMMAND]: "START_SELECTION",
  [START_LIVE_SELECTION_COMMAND]: "START_LIVE_SELECTION",
  [START_PAGE_IMAGES_COMMAND]: "START_PAGE_IMAGES",
} as const;

export function startKeyboardCommand(api: CommandApi = browser): void {
  api.commands?.onCommand?.addListener((command) => {
    const type = Object.hasOwn(COMMAND_MESSAGES, command)
      ? COMMAND_MESSAGES[command as keyof typeof COMMAND_MESSAGES]
      : undefined;
    if (!type) {
      return;
    }

    void api.tabs
      .query({ active: true, currentWindow: true })
      .then(([tab]) => {
        if (typeof tab?.id !== "number") {
          return;
        }
        return api.tabs.sendMessage(tab.id, { type }, { frameId: 0 });
      })
      .catch((error) =>
        console.error(
          "[Screen OCR Translator] Failed to run the shortcut",
          error,
        ),
      );
  });
}
