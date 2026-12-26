import type { Harness } from "@/protocol/Harness";

import { Failure, failure } from "../base/errors.ts";
import type { CatalogModel, Settings } from "../store/settings.ts";
import { HARNESSES } from "../store/wire.ts";

const EFFORTS: readonly string[] = ["low", "medium", "high", "xhigh", "max"];

/** The model an agent named, as `harness:model-id` or by its id alone when only one agent offers it. */
export function findModel(models: readonly CatalogModel[], named: string): CatalogModel | Failure {
  const wanted = named.trim();
  const cut = wanted.indexOf(":");
  const harness = cut < 0 ? undefined : HARNESSES.find((known) => known === wanted.slice(0, cut));
  const found = models.filter(
    (model) =>
      model.id !== "" &&
      (harness === undefined ? model.id === wanted : model.harness === harness && model.id === wanted.slice(cut + 1)),
  );
  const [only] = found;
  if (only === undefined) return failure(`No model “${wanted}”. Use one as list_models prints it.`);
  return found.length === 1 ? only : failure(`More than one harness offers “${wanted}”; name it as harness:model-id.`);
}

export const effortRefusal = (effort: string): Failure | null =>
  EFFORTS.includes(effort) ? null : failure("Choose low, medium, high, xhigh or max effort.");

/** An effort the model does not offer fails the call and names those it does, rather than the child running silently at
 * another. Efforts nobody has discovered yet pass; the agent's own refusal still reaches the parent. */
export function modelEffortRefusal(model: CatalogModel, effort: string): Failure | null {
  if (model.efforts === null || model.efforts.some((level) => level === effort)) return null;
  if (model.efforts.length === 0) return failure(`${model.name} has no effort control; omit \`effort\`.`);
  return failure(
    `${model.name} offers effort ${model.efforts.join(", ")}, not \`${effort}\`; pick one of those or omit \`effort\`.`,
  );
}

/**
 * The model a new session will run, when m4code can know it: the one named, or the user's default model on the default agent
 * when it is listed there. Anything else is the agent's own default, which m4code cannot see. Only an exact match counts: a
 * fallback must never check a model the session would not run.
 */
export function modelToRun(
  models: readonly CatalogModel[],
  settings: Settings,
  harness: Harness,
  named: string | null,
): CatalogModel | Failure | null {
  if (named !== null) {
    const found = findModel(models, named.includes(":") ? named : `${harness}:${named}`);
    if (found instanceof Failure) return found;
    return found.harness === harness ? found : failure(`Model “${named.trim()}” belongs to ${found.harness}, not ${harness}.`);
  }
  const usual = settings.new_session.model;
  return settings.harness === harness ? (models.find((model) => model.harness === harness && model.id === usual) ?? null) : null;
}
