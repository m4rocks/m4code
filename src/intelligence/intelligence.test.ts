import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vite-plus/test";

import { config, roleCommand, roleNames } from "./config";
import { kpis, reportHtml, type Observation } from "./report";

const row = (patch: Partial<Observation> = {}): Observation => ({
  id: "0190a1b2-0000-7000-8000-000000000001", at: 1_700_000_000_000, role: "Engineer", harness: "claude",
  model: "opus", effort: "high", reason: "Auto · preference 1", ...patch,
});

describe("intelligence report", () => {
  it("is self-contained and works with no data", () => {
    const html = reportHtml([]);
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).not.toMatch(/<(script|link)[^>]+(src|href)=/i);
    expect(html).toContain("const DATA=[]");
  });

  it("never lets an observation close the script or inject markup", () => {
    const html = reportHtml([row({ role: "</script><img src=x onerror=alert(1)>", reason: "a\u2028b & <b>" })]);
    expect(html).not.toContain("</script><img");
    expect(html).toContain("\\u003c/script\\u003e");
    expect(html.match(/<\/script>/g)?.length).toBe(1);
  });

  it("renders m4code's own components and inlines the given stylesheet", () => {
    const html = reportHtml([row({ failed: true })], { css: ".x{}</style><b>", theme: "dark" });
    expect(html).toContain('data-theme="dark"');
    expect(html).toContain('data-slot="badge"');
    expect(html).toContain('data-slot="button"');
    expect(html).toContain('data-role="Engineer"');
    expect(html).not.toContain("</style><b>");
  });

  it("ships a summary function that runs on its own in the exported page", () => {
    const rows = [row({ input: 10, cached: 4, durationMs: 1500 }), row({ id: "b", role: "Planner", rewound: true, feedback: "Helpful" })];
    // A fresh context has none of this module's imports, like the exported page.
    const standalone = runInNewContext(`(${kpis.toString()})`) as typeof kpis;
    expect(JSON.stringify(standalone(rows))).toBe(JSON.stringify(kpis(rows)));
    expect(kpis(rows)[1]).toEqual(["Failed or rewound", "50.0%", "1 of 2"]);
  });

  it("keeps rows with missing readings", () => {
    const html = reportHtml([row(), row({ id: "0190a1b2-0000-7000-8000-000000000002", input: 10, cached: 4, quota: 1.5, failed: true })]);
    expect(html).toContain('"quota":1.5');
  });
});

describe("intelligence config", () => {
  it("drops malformed roles and keeps unavailable choices", () => {
    const c = config({ client: { intelligence: { enabled: true, roles: {
      Reviewer: { choices: [{ harness: "codex", model: "gone-model", effort: "high" }, { model: 3 }] },
      "<bad>": { choices: [] },
    } } } });
    expect(c.roles.Reviewer?.choices).toEqual([{ harness: "codex", model: "gone-model", effort: "high" }]);
    expect(c.roles["<bad>"]).toBeUndefined();
    expect(c.reserve).toBe(15);
  });

  it("invokes a role from the composer only when Auto is on", () => {
    const on = config({ client: { intelligence: { enabled: true, roles: { "Release notes": { choices: [], base: "Fast" } } } } });
    expect(roleNames(on)).toContain("Release notes");
    expect(roleCommand("/brainstormer new pricing ideas", on)).toEqual({ name: "Brainstormer", prompt: "new pricing ideas" });
    expect(roleCommand("/release-notes v2", on)).toEqual({ name: "Release notes", prompt: "v2" });
    expect(roleCommand("/compact", on)).toBeNull();
    expect(roleCommand("/brainstormer ideas", config(null))).toBeNull();
  });
});
