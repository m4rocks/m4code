import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useAppStore } from "@/runtime/store";
import { TooltipProvider } from "@/ui/tooltip";

import { Home } from "./Home";

vi.mock("@/runtime/api", () => ({
  api: {
    searchFiles: () => Promise.resolve([]),
    createThread: () => Promise.resolve(null),
    branches: () => Promise.resolve({ current: "main", local: ["main"] }),
  },
}));

vi.mock("@/composer/upload", () => ({ uploadAttachment: () => Promise.resolve(null) }));


function renderHome() {
  // The branch chip reads the folder's branches through React Query.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <Home />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useAppStore.setState({
    threads: {},
    details: {},
    projects: [
      { id: "p1", name: "One", path: "/work/one", branch: null, remote: null, trusted: true, addedAt: 1 },
    ],
    harnesses: [
      {
        harness: "claude",
        name: "Claude Code",
        enabled: true,
        problem: null,
        models: [{ id: "opus", name: "Opus" }],
        efforts: ["low"],
        permissions: ["read-only", "auto", "full-access"],
        capabilities: [],
        steering: "active",
        steeringInterruptsTools: false,
        steeringAcceptsAttachments: true,
        commands: [],
      },
    ],
  });
});

afterEach(cleanup);

describe("Home", () => {
  it("asks what we are working on and shows the new-session composer", () => {
    renderHome();
    expect(screen.getByRole("heading", { name: "What are we working on?" })).toBeTruthy();
    expect(screen.getByLabelText("First message")).toBeTruthy();
  });
});
