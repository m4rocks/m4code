import { Deferred, Effect, Fiber } from "effect";
import { describe, expect, it } from "vite-plus/test";

import { failure, type Failure } from "../base/errors.ts";
import { testAdapter } from "../session/bench.ts";
import { AUTH_UNKNOWN, type Adapter, type AuthReading, SIGNED_OUT, signedInAs } from "./adapter.ts";
import { createMaintenance } from "./maintenance.ts";
import { probeLock } from "./probe.ts";

/** An adapter whose sign-in is asked of the agent itself, as vibe's is. */
const asking = (ask: () => Effect.Effect<AuthReading, Failure>): Adapter => ({
  ...testAdapter("claude"),
  signIn: { ...testAdapter("claude").signIn, status: { ask } },
});

describe("the sign-in reading", () => {
  it("asks an adapter with no status command, and caches the answer until the cache is dropped", async () => {
    let asks = 0;
    let reading: AuthReading = SIGNED_OUT;
    const maintenance = createMaintenance({ fakeAgent: false });
    const adapter = asking(() =>
      Effect.sync(() => {
        asks++;
        return reading;
      }),
    );
    expect(await Effect.runPromise(maintenance.authReading(adapter, null))).toEqual(SIGNED_OUT);
    expect(await Effect.runPromise(maintenance.authReading(adapter, null))).toEqual(SIGNED_OUT);
    expect(asks).toBe(1);

    maintenance.invalidate("claude");
    reading = signedInAs("dev@example.com");
    expect(await Effect.runPromise(maintenance.authReading(adapter, null))).toEqual(signedInAs("dev@example.com"));
    expect(asks).toBe(2);
  });

  it("never asks a fake-agent host, so no real CLI runs", async () => {
    let asks = 0;
    const maintenance = createMaintenance({ fakeAgent: true });
    const adapter = asking(() =>
      Effect.sync(() => {
        asks++;
        return SIGNED_OUT;
      }),
    );
    expect(await Effect.runPromise(maintenance.authReading(adapter, null))).toEqual(AUTH_UNKNOWN);
    expect(asks).toBe(0);
  });

  it("says nothing when the asking fails or the sign-in cannot be read at all", async () => {
    const maintenance = createMaintenance({ fakeAgent: false });
    const failing = asking(() => Effect.fail(failure("no answer")));
    expect(await Effect.runPromise(maintenance.authReading(failing, null))).toEqual(AUTH_UNKNOWN);
    // The bench adapter has no status at all.
    expect(await Effect.runPromise(maintenance.authReading(testAdapter("claude"), null))).toEqual(AUTH_UNKNOWN);
  });

  it("answers the last reading actually made when the probe lock is busy", async () => {
    const maintenance = createMaintenance({ fakeAgent: false });
    const adapter = asking(() => Effect.succeed(SIGNED_OUT));
    expect(await Effect.runPromise(maintenance.authReading(adapter, null))).toEqual(SIGNED_OUT);

    // Hold the probe lock, with the cache dropped: a busy lock answers the last reading, not unknown.
    maintenance.invalidate("claude");
    const taken = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const holder = Effect.runFork(
      probeLock("claude").withPermit(
        Effect.gen(function* () {
          yield* Deferred.succeed(taken, undefined);
          yield* Deferred.await(release);
        }),
      ),
    );
    await Effect.runPromise(Deferred.await(taken));
    expect(await Effect.runPromise(maintenance.authReading(adapter, null))).toEqual(SIGNED_OUT);
    await Effect.runPromise(Deferred.succeed(release, undefined));
    await Effect.runPromise(Fiber.join(holder));
  });

  it("reads again when the cache is dropped mid-read, so the old sign-in is never the recorded one", async () => {
    const maintenance = createMaintenance({ fakeAgent: false });
    let asks = 0;
    const adapter = asking(() =>
      Effect.sync(() => {
        if (++asks > 1) return signedInAs("dev@example.com");
        // The user signs in while the first read is still out.
        maintenance.invalidate("claude");
        return SIGNED_OUT;
      }),
    );
    expect(await Effect.runPromise(maintenance.authReading(adapter, null))).toEqual(signedInAs("dev@example.com"));
    expect(maintenance.lastReading("claude")).toEqual(signedInAs("dev@example.com"));
  });

  it("reads at most twice, and not at all again for another agent's invalidation", async () => {
    const maintenance = createMaintenance({ fakeAgent: false });
    let asks = 0;
    let drop: "codex" | "claude" = "codex";
    const adapter = asking(() =>
      Effect.sync(() => {
        asks++;
        maintenance.invalidate(drop);
        return SIGNED_OUT;
      }),
    );
    await Effect.runPromise(maintenance.authReading(adapter, null));
    expect(asks).toBe(1);

    drop = "claude";
    maintenance.invalidate("claude");
    await Effect.runPromise(maintenance.authReading(adapter, null));
    expect(asks).toBe(3);
  });
});
