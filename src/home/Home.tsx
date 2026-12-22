import { Composer } from "@/composer/Composer";

import { WaitingSessions } from "./WaitingSessions";

/**
 * The main pane when no session is selected, as the old app's Welcome: the question and the box that starts a
 * session, centred on desktop with the box lifted a little above the optical middle, and anchored at the bottom on
 * mobile so the composer stays full-width and thumb-reachable above the soft keyboard.
 */
export function Home() {
  return (
    <div className="flex h-full min-h-0 flex-col md:items-center md:justify-center md:gap-5 md:overflow-y-auto md:px-7 md:pb-24">
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden px-6 md:flex-none md:overflow-visible md:px-0">
        <h1 className="text-center text-2xl tracking-tight text-foreground sm:text-3xl md:text-4xl">
          What are we working on?
        </h1>
      </div>
      <div className="w-full shrink-0 md:max-w-[680px]">
        <Composer threadId={null} />
        <WaitingSessions />
      </div>
    </div>
  );
}
