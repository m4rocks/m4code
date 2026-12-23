import { useContext, useState } from "react";

import { ImageViewer } from "@/components/ImageViewer";
import { useImageFile } from "@/hooks/useImageFile";

import { InThread, linkBase } from "../actions";
import { linkTarget } from "./link.logic";

const WEB_URL = /^https?:\/\//i;
export const DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|ico|avif|svg\+xml);/i;

/** Web images the reader asked for, so one scrolled out of view and back does not ask again. */
const shownRemote = new Set<string>();

/** The site a web image would come from; `null` for one that needs no request. */
function remoteImageHost(src: string | undefined): string | null {
  if (!src || !WEB_URL.test(src)) return null;
  try {
    return new URL(src).host;
  } catch {
    return null;
  }
}

/** An image an agent wrote into its reply. */
export function MarkdownImage({ src, alt }: { src?: string; alt: string }) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState<string | null>(null);
  const base = linkBase(useContext(InThread));
  const target = linkTarget(src ?? "", base.cwd);
  const loaded = useImageFile(target.kind === "file" ? target.path : null, base.hostId);
  const resolvedSrc = target.kind === "file" ? loaded?.url : src && (WEB_URL.test(src) || DATA_IMAGE.test(src)) ? src : null;
  if (!resolvedSrc) {
    return alt ? <span className="text-[13px] text-muted-foreground">{alt}</span> : null;
  }
  // Loading a web image tells its site that this was read, and its address can carry what the agent read elsewhere.
  const site = remoteImageHost(src);
  if (site !== null && asked !== resolvedSrc && !shownRemote.has(resolvedSrc)) {
    return (
      <button
        type="button"
        title={resolvedSrc}
        onClick={() => {
          shownRemote.add(resolvedSrc);
          setAsked(resolvedSrc);
        }}
        className="my-1 inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-[6px] bg-card px-2 py-1 align-middle text-[13px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span className="truncate">{alt ? `Show image “${alt}”` : "Show image"} from {site}</span>
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={alt ? `View image: ${alt}` : "View image"}
        className="my-2 inline-flex max-w-[200px] cursor-pointer items-center overflow-hidden rounded-[6px] bg-card align-middle transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <img
          src={resolvedSrc}
          alt={alt}
          loading="lazy"
          draggable={false}
          className="max-h-[120px] max-w-[200px] object-contain"
        />
      </button>
      <ImageViewer
        open={open}
        onOpenChange={setOpen}
        src={resolvedSrc}
        alt={alt}
        className="w-auto max-w-[90vw] p-2 sm:max-w-[90vw]"
        imageClassName="max-h-[85vh] max-w-full rounded-[6px] object-contain"
      />
    </>
  );
}
