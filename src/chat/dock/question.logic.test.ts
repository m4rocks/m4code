import { expect, it } from "vite-plus/test";

import type { ElicitationField } from "@/protocol/ElicitationField";
import type { PendingRequest } from "@/protocol/PendingRequest";

import { ownAnswerField } from "./question.logic";

const field = (over: Partial<ElicitationField> = {}): ElicitationField =>
  ({ field: "lead", title: "Lead?", kind: "Choice", options: [], note: { field: "own", value: null }, ...over }) as ElicitationField;
const question = (fields: ElicitationField[]): PendingRequest => ({ kind: "question", id: "q", title: "Lead?", fields });

it("takes a typed message as the answer only to one question with one choice of the user's own", () => {
  expect(ownAnswerField(question([field()]))).toBe("lead");
  expect(ownAnswerField(question([field({ note: null } as never)]))).toBeNull();
  expect(ownAnswerField(question([field({ kind: "MultiChoice" })]))).toBeNull();
  expect(ownAnswerField(question([field(), field({ field: "second" })]))).toBeNull();
  expect(ownAnswerField({ kind: "permission", id: "p", title: "", tool: null, options: [] })).toBeNull();
  expect(ownAnswerField(undefined)).toBeNull();
});
