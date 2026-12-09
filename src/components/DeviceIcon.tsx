import { Globe, Laptop, Monitor, Smartphone } from "lucide-react";

/** Picks a device icon for a machine or client label (local desktop, laptop, mobile, browser, or remote host). */
export function DeviceIcon({
  name,
  isLocal = false,
  className,
}: {
  name: string;
  isLocal?: boolean;
  className?: string;
}) {
  if (isLocal) return <Laptop aria-hidden className={className} />;
  const lower = name.toLowerCase();
  if (/iphone|ipad|android|phone|mobile/.test(lower)) {
    return <Smartphone aria-hidden className={className} />;
  }
  if (/chrome|safari|firefox|edge|opera|browser|web/.test(lower)) {
    return <Globe aria-hidden className={className} />;
  }
  if (/mac|laptop|book/.test(lower)) {
    return <Laptop aria-hidden className={className} />;
  }
  return <Monitor aria-hidden className={className} />;
}
