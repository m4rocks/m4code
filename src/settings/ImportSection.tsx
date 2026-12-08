import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { api } from "@/runtime/api";
import { Button } from "@/ui/button";

import { SettingRow, SettingsSection } from "./rows";

/**
 * Settings → Import: what the old GPUI app left behind in its data folder, and one button to adopt it. The
 * preview names the folder so it is clear where the projects and sessions come from.
 */
export function ImportSection() {
  const preview = useQuery({ queryKey: ["importer", "preview"], queryFn: () => api.importerPreview() });
  const [running, setRunning] = useState(false);

  const run = () => {
    setRunning(true);
    void api
      .runImporter()
      .then((result) => {
        toast.success("Imported", {
          description: `${result.projects} projects and ${result.threads} sessions`,
        });
        void preview.refetch();
      })
      .catch((error: unknown) => {
        toast.error("The import failed", { description: String(error) });
      })
      .finally(() => setRunning(false));
  };

  const found = preview.data;

  return (
    <div>
      <SettingsSection
        title="From m4code (GPUI)"
        footnote="Sessions arrive as history; their agents are not restarted."
      >
        {preview.isPending ? (
          <SettingRow label="Looking for the old data folder…" />
        ) : preview.isError ? (
          <SettingRow label="Cannot read the old data folder" description={String(preview.error)} />
        ) : found === undefined || (found.projects === 0 && found.threads === 0) ? (
          <SettingRow label="Nothing to import" description="No projects or sessions were found." />
        ) : (
          <SettingRow
            label={`${found.projects} projects, ${found.threads} sessions`}
            description={found.path ?? "in the host's data folder"}
            control={
              <Button size="sm" variant="secondary" disabled={running} onClick={run}>
                <Download />
                Import
              </Button>
            }
          />
        )}
      </SettingsSection>
    </div>
  );
}
