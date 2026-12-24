// The old Rust programs the interop suite runs, named by environment variables so the suite never guesses where they
// are. Without them its tests are skipped with a clear message.

export const RUST_HOST = process.env["M4CODE_INTEROP_RUST_HOST"] ?? "";
export const RUST_FAKE_AGENT = process.env["M4CODE_INTEROP_RUST_FAKE_AGENT"] ?? "";
export const CONFIGURED = RUST_HOST.trim() !== "" && RUST_FAKE_AGENT.trim() !== "";

export const SKIP_REASON =
  "interop skipped: set M4CODE_INTEROP_RUST_HOST (the old Rust m4code host) and M4CODE_INTEROP_RUST_FAKE_AGENT (the old Rust fake agent)";

if (!CONFIGURED) console.warn(SKIP_REASON);
