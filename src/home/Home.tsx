import { Composer } from "@/composer/Composer";

import { Overview } from "./Overview";

/**
 * The main pane when no session is selected: the question, the box that starts a session, and under it every open
 * session that has something to say. With nothing open the box sits in the middle; on a phone it is anchored at the
 * bottom, full-width and thumb-reachable above the soft keyboard.
 */
export function Home() {
  return (
    <div className="flex h-full min-h-0 flex-col md:block md:overflow-y-auto md:px-7">
      {/* As tall as the pane at least, so auto margins can centre a short page and a long one scrolls from its top. */}
      <div className="flex min-h-0 flex-1 flex-col md:min-h-full md:items-center md:justify-center md:gap-5 md:py-8">
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden px-6 md:flex-none md:overflow-visible md:px-0">
          <h1 className="text-center text-2xl tracking-tight text-foreground sm:text-3xl">
            What are we working on?
          </h1>
        </div>
        <div className="w-full shrink-0 md:max-w-[680px]">
          <Composer threadId={null} />
        </div>
        <div className="hidden w-full max-w-[860px] shrink-0 md:block">
          <Overview />
        </div>
      </div>
    </div>
  );
}
