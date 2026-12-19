import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vite-plus/test";

import { config } from "./config";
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
  it("starts with Auto effort, Context scout, and suggestions on", () => {
    expect(config(null)).toEqual({ autoEffort: true, suggestions: true, scout: true, reserve: 15 });
    expect(config({ client: { intelligence: { suggestions: false, scout: false, reserve: 90 } } })).toEqual({
      autoEffort: true,
      suggestions: false,
      scout: false,
      reserve: 50,
    });
  });
});
