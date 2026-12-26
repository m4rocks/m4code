import { afterEach, describe, expect, it } from "vite-plus/test";

import { useAppStore, type EnvironmentState } from "@/runtime/store";
import type { Welcome } from "@/protocol/Welcome";

import { warmAfterFirstAnswer } from "./warmAfterFirstAnswer";

function environment(welcome: boolean): EnvironmentState {
  return { id: "h1", welcome: welcome ? ({} as Welcome) : null } as EnvironmentState;
}

afterEach(() => {
  useAppStore.setState({ environments: {}, welcome: null });
});

describe("warmAfterFirstAnswer", () => {
  it("waits for any host welcome, then starts once", () => {
    let starts = 0;
    useAppStore.setState({ environments: { h1: environment(false) }, welcome: {} as Welcome });
    warmAfterFirstAnswer(useAppStore, () => starts++);

    expect(starts).toBe(0);
    useAppStore.setState({ environments: { h1: environment(true) } });
    expect(starts).toBe(1);
    useAppStore.setState({ environments: { h1: environment(true), h2: environment(true) } });
    expect(starts).toBe(1);
  });

  it("starts at once when a host already answered, and stops waiting when cleaned up", () => {
    let starts = 0;
    useAppStore.setState({ environments: { h1: environment(true) } });
    warmAfterFirstAnswer(useAppStore, () => starts++);
    expect(starts).toBe(1);

    useAppStore.setState({ environments: { h1: environment(false) } });
    const stop = warmAfterFirstAnswer(useAppStore, () => starts++);
    stop();
    useAppStore.setState({ environments: { h1: environment(true) } });
    expect(starts).toBe(1);
  });
});
