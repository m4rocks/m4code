# m4code task runner. `just` lists the recipes.

set windows-shell := ["powershell.exe", "-NoLogo", "-Command"]

default:
    @just --list

# ---- App (Rust + GPUI) ----------------------------------------------------------------------------

# Build the app.
build: mobile-build
    cargo build --locked

# Run the app.
run: mobile-build
    cargo run --locked

# Rust unit tests for the app and the protocol crate.
test-app:
    cargo test --locked --workspace

# Render Home or Settings to target/screenshots/<scenario>.png without opening a desktop window.
screenshot $M4CODE_SCREENSHOT_SCENARIO="home":
    cargo test --locked --features screenshots -p m4code --lib screenshots::capture -- --exact --ignored --test-threads=1 --nocapture

# Check lints without changing files.
lint:
    cargo clippy --locked --workspace --all-targets -- -D warnings

# Check that the protocol crate builds for the browser client. Needs `rustup target add wasm32-unknown-unknown`.
check-wasm:
    cargo check --locked -p m4code-protocol --target wasm32-unknown-unknown

# Test the Claude bridge's handling of background shells and subagents.
test-bridge:
    node --test bridge/background-shells.test.mjs bridge/subagents.test.mjs

# ---- Mod (Claude Code plugin in mod/) -------------------------------------------------------------

# Tests for the mod: the *.test.ts files in mod/hooks. Needs the `claude` CLI on PATH.
test-mod:
    claude plugin test mod

# ---- Everything -----------------------------------------------------------------------------------

# Every test: the app and the mod.
test: test-app test-bridge test-mod

# What CI checks, plus the mod.
ci: build test-app test-bridge test-mod

# Build the embedded mobile companion (Node is needed only while building).
mobile-build:
    npm --prefix mobile ci
    npm --prefix mobile run build

# Test mobile API handling and the browser UI.
mobile-test:
    npm --prefix mobile test
    npm --prefix mobile run test:browser
