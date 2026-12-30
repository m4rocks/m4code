/**
 * Moves every looping animation (a spinner, a shimmer, a pulse) from one timer, twelve times a second. Left to the
 * browser, a single loop has the page, the GPU and the system's compositor draw at the display's full rate for as long
 * as an agent works, which runs a laptop hot. `steps()` in the CSS is not enough: Chromium still runs the page's main
 * thread on every frame. Paused, the loops cost nothing between beats, and they all move in the same frame.
 */
const BEAT_MS = 1000 / 12;

/** The keyframes that loop. A streamed reply starts an animation with every word, which must not cost a lookup. */
const LOOPS: ReadonlySet<string> = new Set(["spin", "pulse", "tw-shimmer"]);

export function runLoopsOnBeat(): void {
  const loops = new Set<Animation>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const beat = () => {
    const now = performance.now();
    for (const loop of loops) {
      // Its element went away or lost the class; one that comes back starts a new animation.
      if (loop.playState === "idle") loops.delete(loop);
      else if (!document.hidden) loop.currentTime = now;
    }
    if (loops.size > 0 || timer === null) return;
    clearInterval(timer);
    timer = null;
  };

  document.addEventListener("animationstart", (event) => {
    if (!LOOPS.has(event.animationName) || !(event.target instanceof Element)) return;
    for (const animation of event.target.getAnimations()) {
      // Reduced motion plays them once, which ends by itself.
      if (animation.effect?.getTiming().iterations !== Infinity) continue;
      animation.pause();
      loops.add(animation);
    }
    if (loops.size > 0) timer ??= setInterval(beat, BEAT_MS);
  });
}
