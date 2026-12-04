# m4code web client

Compiles the real `m4code` desktop GPUI workspace (`src/lib.rs`, `src/shell.rs`, `Workspace`, `panels/*`, `thread/*`) to `wasm32-unknown-unknown` so desktop and browser run the same interface.

## Build and run

Needs nightly Rust with `rust-src` and `wasm32-unknown-unknown`, plus `wasm-bindgen-cli` matching the locked `wasm-bindgen` version in `Cargo.lock`:

```sh
rustup toolchain install nightly --component rust-src --target wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version '=0.2.129' --locked
./web/build.sh
python3 -I web/serve.py 8787
```

Open `http://127.0.0.1:8787` in a browser with WebGPU or WebGL2, or rebuild the desktop app after `./web/build.sh` to serve `web/dist/` directly from the host at `https://<machine>.<tailnet>.ts.net:8734/web/`.
