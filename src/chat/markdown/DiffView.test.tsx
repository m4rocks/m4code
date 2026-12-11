import { render } from "@testing-library/react";
import { describe, expect, it } from "vite-plus/test";

import { DiffView } from "./DiffView";

/**
 * Pierre's diff renders into a `diffs-container` web component whose shadow tree happy-dom cannot read, so this
 * only proves the component mounts with both sides of the file and the reader's theme.
 */
describe("DiffView", () => {
  it("mounts a diff for the file", () => {
    const { container, getByText } = render(
      <DiffView path="src/a.ts" before={"const a = 1;\n"} after={"const a = 2;\n"} />,
    );
    expect(getByText("src/a.ts")).toBeTruthy();
    expect(container.querySelector("diffs-container")).toBeTruthy();
  });
});
