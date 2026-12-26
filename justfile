# m4code task runner. `just` lists the recipes.

set windows-shell := ["powershell.exe", "-NoLogo", "-Command"]

default:
    @just --list

# Install the dependencies. Needs the `vp` CLI (https://viteplus.dev).
setup:
    vp install --frozen-lockfile

# The desktop app with live reload (Vite on :1420 and the Electron window). It runs as "m4code Dev" with its own
# app id, data folder and link scheme, so it never takes over an installed m4code.
dev:
    vp run desktop

# The host alone, for a browser or a paired device. Extra arguments go to the host, e.g. `just host --port 8734`.
host *args:
    node host/main.ts --host {{args}}

# The web client against a host on port 8734 (`just host --port 8734` in another terminal).
web:
    vp run dev

# A desktop build, unpackaged, in release/.
build:
    node build/package.mjs --dir

# Lint (types included), the unit/host/browser tests, the host import rules, and the contract suite.
check: lint test host-edges contract

lint:
    vp run lint

test:
    vp run test

# The host import/layering rules.
host-edges:
    node scripts/host-edges.ts

# Black-box contract tests: a real TypeScript host against the fake ACP agent, over the wire.
contract:
    vp test run --config tests/contract/vitest.config.ts

# Bundle the Claude Agent SDK Node helper the host runs Claude through, into host/harness/claude/helper.mjs.
claude-sdk:
    vp run build:claude-sdk

# Vendor typescript-language-server's self-contained CLI, minified, which the host runs with Node for the editor.
lsp-server version="6.1.0":
    #!/usr/bin/env bash
    set -euo pipefail
    work="$(mktemp -d)"
    (cd "$work" && npm pack "typescript-language-server@{{version}}" --silent >/dev/null && tar -xzf typescript-language-server-*.tgz)
    node_modules/.bin/esbuild "$work/package/lib/cli.mjs" --minify --keep-names --format=esm --platform=node \
        --target=node20 --legal-comments=none --allow-overwrite \
        --outfile=host/lsp/typescript-language-server.mjs
    # Prevent tsserver / npm / yarn child processes from flashing console windows on Windows.
    node -e '
      const fs = require("node:fs");
      const file = "host/lsp/typescript-language-server.mjs";
      let src = fs.readFileSync(file, "utf8");
      const patches = [
        [/\.fork\(([a-zA-Z_$][\w$]*),([a-zA-Z_$][\w$]*),\{silent:!0,/g, ".fork($1,$2,{silent:!0,windowsHide:!0,"],
        [/\.fork(\)?)\("",\[\],\{cwd:([a-zA-Z_$][\w$]*),env:([a-zA-Z_$][\w$]*),execArgv:\["-e",([a-zA-Z_$][\w$]*)\]\}/g, ".fork$1(\"\",[],{cwd:$2,env:$3,execArgv:[\"-e\",$4],windowsHide:!0}"],
        [/=\{encoding:"utf8",env:([a-zA-Z_$][\w$]*)\};([a-zA-Z_$][\w$]*)\(\)&&\(([a-zA-Z_$][\w$]*)\.shell=!0\)/g, "={encoding:\"utf8\",env:$1,windowsHide:!0};$2()&&($3.shell=!0)"],
        [/=\{encoding:"utf8"\};([a-zA-Z_$][\w$]*)\(\)&&\(([a-zA-Z_$][\w$]*)\.shell=!0\)/g, "={encoding:\"utf8\",windowsHide:!0};$1()&&($2.shell=!0)"],
      ];
      for (const [re, rep] of patches) {
        const next = src.replace(re, rep);
        if (next === src) throw new Error("Expected patch did not match: " + re);
        src = next;
      }
      fs.writeFileSync(file, src);
    '
    cp "$work/package/LICENSE" host/lsp/typescript-language-server.LICENSE
    rm -rf "$work"
