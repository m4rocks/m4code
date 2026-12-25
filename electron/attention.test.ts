import { describe, expect, it } from "vite-plus/test";

import { Attention, IDLE_SECONDS, type IdleState } from "./attention.ts";

const sources = () => {
  const state = { focused: false, idle: "active" as IdleState };
  return { state, needs: { focused: () => state.focused, idleState: () => state.idle } };
};

describe("attention", () => {
  it("waits five minutes of idle before the user counts as away", () => {
    expect(IDLE_SECONDS).toBe(300);
  });

  it("reads the window in front and the OS idle state", () => {
    const { state, needs } = sources();
    const attention = new Attention(needs);
    // Out of focus but at the computer: the desktop shows the notice, the phone stays quiet.
    expect(attention.current()).toEqual({ visible: false, active: true });
    state.focused = true;
    expect(attention.current()).toEqual({ visible: true, active: true });
    // In front but idle five minutes: not visible any more, so the phone hears it (see the regression test below).
    state.idle = "idle";
    expect(attention.current()).toEqual({ visible: false, active: false });
    state.idle = "unknown";
    expect(attention.current()).toEqual({ visible: false, active: false });
  });

  it("reports not visible when the user walks away from a window in front", () => {
    const { state, needs } = sources();
    state.focused = true;
    const attention = new Attention(needs);
    expect(attention.current()).toEqual({ visible: true, active: true });
    // Idle five minutes with the window still in front: the phone must hear it, so visible goes false.
    state.idle = "idle";
    expect(attention.current()).toEqual({ visible: false, active: false });
    // Locked with the window in front: the same.
    state.idle = "active";
    attention.lock(true);
    expect(attention.current()).toEqual({ visible: false, active: false });
    // And each change is told to listeners, so the shell reports it to the host at once.
    let heard = 0;
    attention.onChange(() => {
      heard++;
    });
    attention.lock(false);
    expect(attention.current()).toEqual({ visible: true, active: true });
    expect(heard).toBe(1);
    state.idle = "idle";
    attention.refresh();
    expect(attention.current()).toEqual({ visible: false, active: false });
    expect(heard).toBe(2);
  });

  it("treats a locked screen as away whatever the idle state says", () => {
    const { state, needs } = sources();
    const attention = new Attention(needs);
    attention.lock(true);
    expect(attention.current()).toEqual({ visible: false, active: false });
    state.idle = "idle";
    attention.lock(false);
    expect(attention.current().active).toBe(false);
    state.idle = "active";
    attention.refresh();
    expect(attention.current().active).toBe(true);
  });

  it("tells listeners when the state changes, and once when first read", () => {
    const { state, needs } = sources();
    const attention = new Attention(needs);
    let heard = 0;
    const off = attention.onChange(() => {
      heard++;
    });
    attention.refresh();
    expect(heard).toBe(1);
    attention.refresh();
    expect(heard).toBe(1);
    state.focused = true;
    attention.refresh();
    expect(heard).toBe(2);
    attention.refresh();
    expect(heard).toBe(2);
    state.idle = "idle";
    attention.refresh();
    expect(heard).toBe(3);
    // Locking changes nothing while already away, and unlocking alone does not make the user active.
    attention.lock(true);
    expect(heard).toBe(3);
    state.idle = "active";
    attention.lock(false);
    expect(heard).toBe(4);
    off();
    state.focused = false;
    attention.refresh();
    expect(heard).toBe(4);
  });
});
