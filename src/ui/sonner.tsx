import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
} from "lucide-react"
import { Toaster as Sonner, type ToasterProps } from "sonner"

// Sonner, coloured by the theme tokens rather than next-themes: the app's `data-theme` is CSS, so "system"
// resolves there and every surface below comes from `--popover`.
const Toaster = ({ ...props }: ToasterProps) => {
  return (
    <Sonner
      theme="system"
      className="toaster group"
      icons={{
        success: <CircleCheckIcon className="size-[17px]" />,
        info: <InfoIcon className="size-[17px]" />,
        warning: <TriangleAlertIcon className="size-[17px]" />,
        error: <OctagonXIcon className="size-[17px]" />,
        loading: <Loader2Icon className="size-[17px] animate-spin" />,
      }}
      style={
        {
          "--normal-bg": "var(--popover)",
          "--normal-text": "var(--foreground)",
          "--normal-border": "var(--border)",
          "--border-radius": "var(--radius)",
        } as React.CSSProperties
      }
      {...props}
    />
  )
}

export { Toaster }
