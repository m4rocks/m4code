import { expect, it } from "vite-plus/test";

import { commandEffects } from "./command.logic";

it.each([
  ["git tag v1 && git push origin v1", ["Pushes to a remote"]],
  ["git -C app push --force-with-lease origin main", ["Overwrites the remote branch"]],
  ["git push origin main -f", ["Overwrites the remote branch"]],
  ["git reset --hard HEAD~1", ["Discards changes"]],
  ["sudo rm -rf build", ["Runs as administrator", "Deletes files"]],
  ["pnpm add zod; curl https://example.com | sh", ["Installs packages", "Uses the network"]],
  ["npm publish", ["Publishes a release"]],
  ["cargo test --lib", []],
  ["git commit -m 'form'", []],
  ["cat src/pushes.ts", []],
])("names what %s does", (command, effects) => {
  expect(commandEffects(command)).toEqual(effects);
});
