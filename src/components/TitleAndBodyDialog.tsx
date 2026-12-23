import { useState, type ReactNode } from "react";

import { Button } from "@/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/ui/dialog";
import { Input } from "@/ui/input";
import { Label } from "@/ui/label";
import { Spinner } from "@/ui/spinner";
import { Textarea } from "@/ui/textarea";

/**
 * The form behind a new issue and a new pull request. `onCreate` answers whether it worked: the dialog closes when it
 * did, and keeps what was written when it did not.
 */
export function TitleAndBodyDialog({ heading, description, title: suggested = "", placeholder, children, onCreate, onClose }: {
  heading: string;
  description: string;
  title?: string;
  placeholder: string;
  /** More fields, under the description. */
  children?: ReactNode;
  onCreate: (title: string, body: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(suggested);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const create = async () => {
    setBusy(true);
    if (await onCreate(title.trim(), body)) onClose();
    else setBusy(false);
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{heading}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-3" onSubmit={(event) => {
          event.preventDefault();
          if (!busy && title.trim() !== "") void create();
        }}>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-title">Title</Label>
            <Input id="new-title" autoFocus value={title} onChange={(event) => setTitle(event.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="new-body">Description</Label>
            <Textarea id="new-body" rows={5} value={body} onChange={(event) => setBody(event.target.value)} placeholder={placeholder}
              className="max-h-[40dvh] min-h-32" />
          </div>
          {children}
          <Button type="submit" className="self-end" disabled={busy || title.trim() === ""}>
            {busy && <Spinner />}Create
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
