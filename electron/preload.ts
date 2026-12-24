/** The whole of what the page can ask of the app: the calls of {@link DesktopBridge}, each answered by the main process. */
import { contextBridge, ipcRenderer } from "electron";

import { BRIDGE_CALLS, BRIDGE_NAME, type BridgeAnswer } from "../src/platform/electron/bridge.ts";

contextBridge.exposeInMainWorld(
  BRIDGE_NAME,
  Object.fromEntries(
    BRIDGE_CALLS.map((call) => [
      call,
      async (...args: unknown[]) => {
        const answer = (await ipcRenderer.invoke(`m4code:${call}`, ...args)) as BridgeAnswer;
        if ("error" in answer) throw new Error(answer.error);
        return answer.value;
      },
    ]),
  ),
);

// Chromium's own `window.close()` destroys the window without the `close` event, past the tray and the running
// sessions, so the page's call takes the same way as the window's button.
contextBridge.executeInMainWorld({
  func: (name: string) => {
    window.close = () => void (window as unknown as Record<string, { close: () => Promise<void> }>)[name]!.close();
  },
  args: [BRIDGE_NAME],
});
