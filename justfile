# m4code task runner. `just` lists the recipes.

set windows-shell := ["powershell.exe", "-NoLogo", "-Command"]

default:
    @just --list

# Install the web client's dependencies and the commit-msg hook.
setup:
    bun install --frozen-lockfile
    git config core.hooksPath .githooks

# The desktop app with live reload (Vite on :1420 and the Tauri window).
dev:
    bun tauri dev

# The host alone, for a browser or a paired device. Extra arguments go to the host, e.g. `just host --port 8734`.
host *args:
    cd src-tauri && cargo run --locked --no-default-features -- --host {{args}}

# The web client against a host on port 8734 (`just host --port 8734` in another terminal).
web:
    bun run dev

# A debug build of the desktop bundle.
build:
    bun tauri build --debug

# A release build of the desktop bundle.
release:
    bun tauri build

# Regenerate the TypeScript protocol types from the Rust ones.
protocol:
    cd src-tauri && cargo test --locked --no-default-features --lib export_bindings -q
    bun -e 'for (const f of new Bun.Glob("src/protocol/**/*.ts").scanSync()) { const t = await Bun.file(f).text(); await Bun.write(f, t.replaceAll(/\bbigint\b/g, "number")); }'

# Fail when the committed protocol types differ from what the Rust types generate.
protocol-drift: protocol
    git diff --exit-code -- src/protocol

# Rust lints and tests without the window, which is how CI runs them.
rust:
    cd src-tauri && cargo clippy --locked --no-default-features --all-targets -- -D warnings
    cd src-tauri && cargo test --locked --no-default-features

# Clippy on the desktop shell too (needs the WebKitGTK dev packages on Linux).
rust-gui:
    cd src-tauri && cargo clippy --locked --all-targets -- -D warnings

# Web client checks.
web-check:
    bun run typecheck
    bun run lint
    bun run test

# The scripted host demo: send, approve, answer, checkpoints, kill and restart, no duplicate prompt.
demo:
    cd src-tauri && cargo build --locked --no-default-features
    bun scripts/rpc.ts

# Everything CI checks.
check: rust web-check protocol-drift demo
    bun scripts/module-edges.ts
    bun scripts/commit-msg.ts --range origin/main..HEAD

# Tests for the Claude Code plugin in mod/. Needs the `claude` CLI on PATH.
test-mod:
    claude plugin test mod
