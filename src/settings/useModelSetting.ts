import { modelCatalog, type DefaultOption, type PickerModel } from "@/components/ModelPicker";
import { useAppStore } from "@/runtime/store";

import { decodeModel, readSetting, storedModel } from "./settings.logic";
import { writeSetting } from "./writer";

/**
 * A setting that holds one `{ harness, id }` model for background work (`text_generation_model`,
 * `architecture_model`, `advisor_model`, `scout_model`), as a model picker. `fallback` names the top option that
 * clears it; without one the setting can only be set, and the button reads "Choose a model" until it is.
 * Pass `{ none: true }` to add a "None" option that disables the feature (persisted as `"none"`).
 */
export function useModelSetting(path: string, fallback: string | null, options?: { none?: boolean }) {
  const settings = useAppStore((state) => state.settings);
  const infos = useAppStore((state) => state.harnesses);
  const isNone = options?.none === true && readSetting(settings, path) === "none";
  const picked = isNone ? null : decodeModel(storedModel(settings, path));
  const info = picked ? infos.find((candidate) => candidate.harness === picked.harness) : undefined;
  const topOptions: DefaultOption[] = [];
  if (fallback !== null) {
    topOptions.push({
      label: fallback,
      selected: !isNone && picked === null,
      onPick: () => writeSetting(path, null),
    });
  }
  if (options?.none) {
    topOptions.push({
      label: "None",
      selected: isNone,
      onPick: () => writeSetting(path, "none"),
    });
  }
  const picker: PickerModel = {
    models: modelCatalog(infos),
    selected: { harness: picked?.harness ?? null, model: picked?.id ?? null },
    modelName: isNone
      ? "None"
      : picked
        ? (info?.models.find((model) => model.id === picked.id)?.name ?? picked.id)
        : (fallback ?? "Choose a model"),
    effortName: null,
    defaultOption: topOptions.length > 0 ? topOptions : null,
    onPickModel: (choice) => writeSetting(path, { harness: choice.harness, id: choice.id }),
    thinking: null,
  };
  return { picked, isNone, picker, reset: picked !== null || isNone ? () => writeSetting(path, null) : undefined };
}
