import { Composer } from "@/composer/Composer";

/**
 * The main pane when no session is selected, as the old app's Welcome: the question and the box that starts a
 * session, centred, with the box lifted a little above the optical middle. The session list is the sidebar's job.
 */
export function Home() {
  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-5 overflow-y-auto px-7 pb-24">
      <h1 className="text-center text-[25px] font-medium tracking-tight text-foreground">What are we working on?</h1>
      <div className="w-full max-w-[680px]">
        <Composer threadId={null} />
      </div>
    </div>
  );
}
