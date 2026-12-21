import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/ui/command";
import { useContinuationChoice } from "@/runtime/relay";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/ui/alert-dialog";

export function ContinueDialog() {
  const choice = useContinuationChoice((s) => s.choice);
  if (!choice) return null;
  const confirm = choice.options.length === 1 && choice.options[0]?.id === "yes";
  return (
    <AlertDialog open onOpenChange={(open) => { if (!open) choice.resolve(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{choice.title}</AlertDialogTitle>
          <AlertDialogDescription>{choice.message}</AlertDialogDescription>
        </AlertDialogHeader>
        {!confirm && (
          <Command>
            <CommandInput placeholder="Find a project" aria-label="Find a project" />
            <CommandList className="max-h-[45dvh]">
              <CommandEmpty>No matching project.</CommandEmpty>
              {choice.options.map((option) => (
                <CommandItem key={option.id} value={option.name} onSelect={() => choice.resolve(option.id)}>
                  <span className="break-all">{option.name}</span>
                </CommandItem>
              ))}
            </CommandList>
          </Command>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          {confirm && <AlertDialogAction onClick={() => choice.resolve("yes")}>Continue</AlertDialogAction>}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
