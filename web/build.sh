#!/bin/sh
# Builds the real m4code GPUI UI for the browser into web/dist/.
# GPUI's web scheduler uses wasm threads, so this needs nightly Rust with rust-src and wasm32-unknown-unknown.
set -eu
cd "$(dirname "$0")/.."
rm -rf web/dist
mkdir -p web/dist
RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals \
 -C link-arg=--shared-memory -C link-arg=--max-memory=1073741824 -C link-arg=--import-memory \
 -C link-arg=--export=__wasm_init_tls -C link-arg=--export=__tls_size \
 -C link-arg=--export=__tls_align -C link-arg=--export=__tls_base" \
  cargo +nightly build -p m4code-web --lib --target wasm32-unknown-unknown --release --config 'profile.release.strip=false' -Z build-std=std,panic_abort
wasm-bindgen --target web --out-dir web/dist target/wasm32-unknown-unknown/release/m4code_web.wasm
cp web/index.html web/main.js web/sw.js web/manifest.webmanifest web/icon-192.png web/icon-512.png web/dist/
touch build.rs
