/** Reserve space while a fresh answer is in flight. Fast reads finish before the fade starts. */
export function LoadingRows({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div role="status" className="w-full space-y-3 px-3 py-4 motion-safe:animate-in motion-safe:fade-in motion-safe:motion-delay-150 motion-safe:fill-mode-backwards">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} aria-hidden className="h-3 rounded-sm bg-muted motion-safe:animate-pulse odd:w-4/5 even:w-3/5" />
      ))}
    </div>
  );
}
