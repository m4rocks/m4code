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
