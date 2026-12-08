import { toast } from "sonner";

import type { JsonValue } from "@/protocol/serde_json/JsonValue";
import { api } from "@/runtime/api";

import { applyTheme, type Theme } from "./settings.logic";

/**
 * Writes one setting and reports a refusal. The host publishes the new settings as an event, so the dialog
 * never keeps its own copy: what the sections read is always what the host holds.
 */
export function writeSetting(path: string, value: JsonValue): void {
  void api.setSettings(path, value).catch((error: unknown) => {
    toast.error("That setting was not saved", { description: String(error) });
  });
}

/**
 * The theme is drawn by this window as well as stored, so it changes before the host answers. Any other client
 * with the same settings follows on its own.
 */
export function chooseTheme(theme: Theme): void {
  applyTheme(theme);
  writeSetting("client.theme", theme);
}
