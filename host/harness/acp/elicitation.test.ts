import { expect, it } from "vite-plus/test";

import { parseElicitation, toJsonValue } from "./elicitation.ts";

const none = () => null;
const form = (properties: object, rest: object = {}, required: string[] = []) => ({ mode: "form", ...rest, requestedSchema: { type: "object", required, properties } });

it("asks choices, and lets optional text be skipped", () => {
  const fields = parseElicitation(
    form(
      {
        db: { type: "string", oneOf: [{ const: "pg", title: "PostgreSQL", description: "Relational" }] },
        other: { type: "string", title: "Other" },
        reason: { type: "string", title: "Why?" },
      },
      { message: "Pick" },
      ["reason"],
    ),
    none,
  );
  expect(fields).toEqual([
    { title: "Pick", field: "db", kind: "Choice", options: [{ value: "pg", label: "PostgreSQL", description: "Relational" }], note: null },
    { title: "Other", field: "other", kind: "Text", options: [{ value: "", label: "Skip", description: null }], note: null },
    { title: "Why?", field: "reason", kind: "Text", options: [], note: null },
  ]);
});

it("titles a single question with the message, and says something when there is no title", () => {
  const title = (schema: object, rest: object) => parseElicitation(form({ a: { type: "boolean", ...schema } }, rest), none)[0]?.title;
  expect([title({ title: "T" }, { message: " M " }), title({ description: "D" }, {}), title({ title: " " }, {})]).toEqual(["M", "D", "The agent has a question"]);
});

it("reads enums with names, lists, numbers and yes or no", () => {
  const fields = parseElicitation(
    form({
      a: { type: "string", enum: ["x", 3, "y"], enumNames: ["Ex", "three", " "] },
      b: { type: "array", items: { anyOf: [{ const: "1", title: "One" }] } },
      c: { type: "array", items: { enum: ["q"] } },
      d: { type: "integer" },
      e: { type: "boolean" },
      f: { type: "string", enum: [] },
      g: { type: "object" },
    }),
    none,
  );
  expect(fields.map((field) => [field.field, field.kind, field.options.map((option) => option.label)])).toEqual([
    ["a", "Choice", ["Ex", "y"]],
    ["b", "MultiChoice", ["One"]],
    ["c", "MultiChoice", ["q"]],
    ["d", { Number: { whole: true } }, []],
    ["e", "Boolean", ["Yes", "No"]],
  ]);
});

it("ties a field for the user's own words to the question it answers", () => {
  const fields = parseElicitation(form({ q: { type: "string", enum: ["a"] }, q_other: { type: "string" } }), (field) => (field === "q_other" ? ["q", "Other"] : null));
  expect(fields.map((field) => [field.field, field.note])).toEqual([["q", { field: "q_other", value: "Other" }]]);
  const lost = parseElicitation(form({ q_other: { type: "string" } }), () => ["missing", null]);
  expect(lost.map((field) => field.field)).toEqual(["q_other"]);
});

it("does not ask what is not a form", () => {
  expect([parseElicitation({ mode: "url", requestedSchema: { properties: { a: { type: "boolean" } } } }, none), parseElicitation({}, none)]).toEqual([[], []]);
});

it("writes answers in the type the form wants", () => {
  const whole = { Number: { whole: true } };
  const any = { Number: { whole: false } };
  expect([toJsonValue("Text", ["a"]), toJsonValue("Choice", []), toJsonValue("MultiChoice", ["a", "b"]), toJsonValue("Boolean", ["true"]), toJsonValue("Boolean", ["yes"])]).toEqual(["a", "", ["a", "b"], true, false]);
  expect([toJsonValue(whole, [" 42 "]), toJsonValue(whole, ["4.5"]), toJsonValue(any, ["4.5"]), toJsonValue(any, ["-1e3"]), toJsonValue(any, ["many"]), toJsonValue(any, [""])]).toEqual([42, "4.5", 4.5, -1000, "many", ""]);
});
