/** The main process's end of the bridge: every call is answered only for the app's own page in the app's window. */
import { type BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";

import { BRIDGE_CALLS, type BridgeAnswer, type DesktopBridge } from "../src/platform/electron/bridge.ts";
import { originOf } from "./security.ts";

/** What a call gets is whatever the page sent, so each handler checks its own. */
export type Handlers = { readonly [Call in keyof DesktopBridge]: (...args: unknown[]) => Promise<Awaited<ReturnType<DesktopBridge[Call]>>> };

export const textArgument = (value: unknown): string => {
  if (typeof value !== "string") throw new Error("Refused.");
  return value;
};

export function serveBridge(handlers: Handlers, window: () => BrowserWindow | null, origin: string): void {
  const ours = (event: IpcMainInvokeEvent): boolean => {
    const contents = window()?.webContents;
    return (
      contents !== undefined &&
      event.sender === contents &&
      event.senderFrame !== null &&
      event.senderFrame === contents.mainFrame &&
      originOf(event.senderFrame.url) === origin
    );
  };
  for (const call of BRIDGE_CALLS) {
    ipcMain.handle(`m4code:${call}`, async (event, ...args: unknown[]): Promise<BridgeAnswer> => {
      if (!ours(event)) return { error: "Refused." };
      try {
        return { value: await handlers[call](...args) };
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) };
      }
    });
  }
}
