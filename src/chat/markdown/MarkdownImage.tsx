import { useContext, useEffect, useState } from "react";

import { ImageViewer } from "@/components/ImageViewer";
import { useImageFile } from "@/hooks/useImageFile";

import { InThread, linkBase } from "../actions";
import { linkTarget } from "./link.logic";

const WEB_URL = /^https?:\/\//i;
export const DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|bmp|ico|avif|svg\+xml);/i;

/** Web images the reader asked for, so one scrolled out of view and back does not ask again. */
const shownRemote = new Set<string>();

/** The most room an image takes in a reply, in pixels. */
const WIDTH = 200;
const HEIGHT = 120;

interface Box { width: number; height: number; frame: number }

/**
 * The room each image took once it was here, or null for one that could not be read. A row scrolled out of view and
 * back downloads its images again, and must not change height under the reader meanwhile.
 */
const boxes = new Map<string, Box | null>();

/** Any image bigger than the most it may take stands in a frame of the full height, the one held while it downloads. */
function boxOf(width: number, height: number): Box {
  const scale = Math.min(1, WIDTH / width, HEIGHT / height);
  return { width: width * scale, height: height * scale, frame: scale < 1 ? HEIGHT : height };
}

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
  const key = `${base.hostId ?? ""}\n${target.kind === "file" ? target.path : src}`;
  const [measured, setMeasured] = useState<{ key: string; box: Box | null } | null>(null);
  const box = measured?.key === key ? measured.box : boxes.get(key);
  const measure = (found: Box | null) => {
    boxes.set(key, found);
    setMeasured({ key, box: found });
  };
  const unreadable = loaded?.error !== undefined;
  useEffect(() => {
    if (unreadable) boxes.set(key, null);
  }, [unreadable, key]);
  const resolvedSrc = target.kind === "file" ? loaded?.url : src && (WEB_URL.test(src) || DATA_IMAGE.test(src)) ? src : null;
  const downloading = target.kind === "file" && loaded === null && box !== null;
  if (!resolvedSrc && !downloading) {
    return alt ? <span className="text-2sm text-muted-foreground">{alt}</span> : null;
  }
  // Loading a web image tells its site that this was read, and its address can carry what the agent read elsewhere.
  const site = remoteImageHost(src);
  if (site !== null && resolvedSrc && asked !== resolvedSrc && !shownRemote.has(resolvedSrc)) {
    return (
      <button
        type="button"
        title={resolvedSrc}
        onClick={() => {
          shownRemote.add(resolvedSrc);
          setAsked(resolvedSrc);
        }}
        className="my-1 inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-sm bg-card px-2 py-1 align-middle text-2sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span className="truncate">{alt ? `Show image “${alt}”` : "Show image"} from {site}</span>
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        disabled={!resolvedSrc}
        onClick={() => setOpen(true)}
        style={{ height: box?.frame ?? HEIGHT, width: box?.width ?? WIDTH }}
        aria-label={alt ? `View image: ${alt}` : "View image"}
        className="my-2 inline-flex max-w-full cursor-pointer items-center justify-center overflow-hidden rounded-sm bg-card align-middle transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {resolvedSrc ? (
          <img
            src={resolvedSrc}
            alt={alt}
            loading="lazy"
            draggable={false}
            onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => {
              // An SVG without a size of its own has none to give, and fills the room there is.
              measure(boxOf(naturalWidth || WIDTH, naturalHeight || HEIGHT));
            }}
            onError={() => measure(null)}
            style={box ? { width: box.width, height: box.height } : undefined}
            className="max-h-full max-w-full object-contain"
          />
        ) : null}
      </button>
      {resolvedSrc ? (
        <ImageViewer
          open={open}
          onOpenChange={setOpen}
          src={resolvedSrc}
          alt={alt}
          className="w-auto max-w-[90vw] p-2 sm:max-w-[90vw]"
          imageClassName="max-h-[85vh] max-w-full rounded-sm object-contain"
        />
      ) : null}
    </>
  );
}
