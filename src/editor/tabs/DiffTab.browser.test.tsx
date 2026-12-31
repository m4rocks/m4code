import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";

import type { FileDiff } from "@/protocol/FileDiff";
import type { GitStatus } from "@/protocol/GitStatus";

import { DiffTab } from "./DiffTab";

/**
 * The diff tab's phone behaviour: unified whatever the desktop chose, no layout toggle, and a line-wrap toggle that
 * persists. The renderer is stood in for a div that reports the options it was handed; the tests run in order
 * because the style choice is remembered across tabs for the session.
 */

const narrow = vi.hoisted(() => ({ value: false }));
vi.mock("@/hooks/useMediaQuery", () => ({
  NARROW_QUERY: "(max-width: 767px)",
  useNarrow: () => narrow.value,
}));

vi.mock("@/chat/actions", () => ({ notifyFailure: vi.fn() }));

const gitStatus = vi.hoisted(() => ({ value: null as GitStatus | null }));
vi.mock("@/context/useGitStatus", () => ({ useGitStatus: () => ({ status: gitStatus.value, reload: vi.fn() }) }));

const gitDiff = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/api", () => ({
  api: { gitDiff, checkpointDiff: vi.fn(), sendMessage: vi.fn(), putFile: vi.fn() },
  activeSessionHostId: () => "h",
  hostForThread: () => "h",
}));

vi.mock("@pierre/diffs", () => ({
  parseDiffFromFile: () => ({ hunks: [] }),
  registerCustomTheme: () => {},
  resolveTheme: () => Promise.resolve({ textmate: { settings: [] } }),
}));

vi.mock("@pierre/diffs/react", () => ({
  FileDiff: (props: { options: { diffStyle: string; overflow: string } }) => (
    <div data-testid="pierre-diff" data-style={props.options.diffStyle} data-overflow={props.options.overflow} />
  ),
}));

const file: FileDiff = { path: "a.ts", oldPath: null, old: "old\n", new: "new\n", binary: false };
const tab = { kind: "diff", cwd: "/repo", hostId: "h", threadId: null } as const;

beforeAll(() => {
  // React only wraps state updates in `act` when the environment says it is a test.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
});

beforeEach(() => {
  localStorage.clear();
  narrow.value = false;
  gitStatus.value = null;
  gitDiff.mockReset();
  gitDiff.mockResolvedValue([file]);
});

afterEach(() => {
  cleanup();
});

it("defaults to unified on desktop and remembers an explicit split choice", async () => {
  render(<DiffTab tab={tab} />);
  const pierre = await screen.findByTestId("pierre-diff");
  expect(pierre.getAttribute("data-style")).toBe("unified");
  fireEvent.click(screen.getByRole("radio", { name: "Split" }));
  await waitFor(() => expect(screen.getByTestId("pierre-diff").getAttribute("data-style")).toBe("split"));
});

it("forces unified on a phone and hides the layout toggle, whatever was chosen on desktop", async () => {
  // The split chosen above is remembered for the session; a phone still never gets two narrow columns.
  narrow.value = true;
  render(<DiffTab tab={tab} />);
  const pierre = await screen.findByTestId("pierre-diff");
  expect(pierre.getAttribute("data-style")).toBe("unified");
  expect(screen.getByRole("radiogroup", { name: "Diff layout" }).className).toContain("max-md:hidden");
});

it("resumes the saved choice back on desktop", async () => {
  render(<DiffTab tab={tab} />);
  const pierre = await screen.findByTestId("pierre-diff");
  expect(pierre.getAttribute("data-style")).toBe("split");
});

it("keeps the commit message while hiding the commit bar when nothing is committable", async () => {
  const view = render(<DiffTab tab={tab} />);
  await screen.findByTestId("pierre-diff");
  const message = screen.getByLabelText("Commit message") as HTMLTextAreaElement;
  const wrapper = message.closest("form")?.parentElement;
  expect(wrapper?.className).toContain("hidden");
  fireEvent.change(message, { target: { value: "my message" } });

  gitStatus.value = { branch: "main", upstream: null, ahead: 0, behind: 0, files: [{ path: "a.ts", status: "M", added: 1, removed: 0 }] };
  view.rerender(<DiffTab tab={tab} />);
  await waitFor(() => expect(message.closest("form")?.parentElement?.className).not.toContain("hidden"));
  expect((screen.getByLabelText("Commit message") as HTMLTextAreaElement).value).toBe("my message");
});

it("wraps long lines on request and remembers it across tabs", async () => {
  const first = render(<DiffTab tab={tab} />);
  const pierre = await screen.findByTestId("pierre-diff");
  expect(pierre.getAttribute("data-overflow")).toBe("scroll");
  const toggle = screen.getByRole("button", { name: "Wrap long lines" });
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(toggle);
  await waitFor(() => expect(screen.getByTestId("pierre-diff").getAttribute("data-overflow")).toBe("wrap"));
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  expect(localStorage.getItem("m4code.diffWrap")).toBe("1");
  first.unmount();
  render(<DiffTab tab={tab} />);
  await waitFor(() => expect(screen.getByTestId("pierre-diff").getAttribute("data-overflow")).toBe("wrap"));
});
