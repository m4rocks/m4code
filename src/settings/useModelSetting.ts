import { modelCatalog, type PickerModel } from "@/components/ModelPicker";
import { useAppStore } from "@/runtime/store";

import { modelSetting } from "./settings.logic";
import { writeSetting } from "./writer";

/**
 * A setting that holds one `{ harness, id }` model for background work (`text_generation_model`, `architecture_model`),
 * as a model picker. `fallback` names the top option that clears it; without one the setting can only be set, and the
 * button reads "Choose a model" until it is.
 */
export function useModelSetting(path: string, fallback: string | null) {
  const settings = useAppStore((state) => state.settings);
  const infos = useAppStore((state) => state.harnesses);
  const picked = modelSetting(settings, path);
  const info = picked ? infos.find((candidate) => candidate.harness === picked.harness) : undefined;
  const picker: PickerModel = {
    models: modelCatalog(infos),
    selected: { harness: picked?.harness ?? null, model: picked?.id ?? null },
    modelName: picked
      ? (info?.models.find((model) => model.id === picked.id)?.name ?? picked.id)
      : (fallback ?? "Choose a model"),
    effortName: null,
    defaultOption:
      fallback === null
        ? null
        : {
            label: fallback,
            selected: picked === null,
            onPick: () => writeSetting(path, null),
          },
    onPickModel: (choice) => writeSetting(path, { harness: choice.harness, id: choice.id }),
    thinking: null,
  };
  return { picked, picker, reset: picked !== null ? () => writeSetting(path, null) : undefined };
}
