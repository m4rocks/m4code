/**
 * Signs a packaged Mac app again, with m4code's own certificate in place of the ad hoc signature. macOS keeps what the
 * user allowed or denied (Desktop, Downloads, Photos…) against who signed the app, and an ad hoc signature is a hash of
 * that one build, so every update asked for everything again.
 *
 *   MAC_SIGNING_KEY=… node build/sign-mac.mjs <m4code_….app.tar.gz>
 *
 * The certificate is self-signed (there is no Apple developer account) and public; its key is only in the release's
 * secrets and the maintainer's backup. Replacing either asks every user again, once. Needs `rcodesign`.
 */
import { spawnSync } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CERTIFICATE = join(dirname(fileURLToPath(import.meta.url)), "mac-certificate.pem");

function run(program, args, cwd) {
  const done = spawnSync(program, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (done.error) throw new Error(`Could not run ${program}.`, { cause: done.error });
  if (done.status !== 0) throw new Error(`${program} failed: ${done.stderr.trim()}`);
}

/**
 * What macOS is to know the app by, `identifier "…" and certificate root = H"…"`, as it is compiled into the program:
 * a length and then operators (6 and, 2 identifier, 4 certificate hash, of the root), each text padded to four bytes.
 *
 * @param {string} identifier
 * @param {X509Certificate} certificate
 */
export function requirement(identifier, certificate) {
  const word = (value) => {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32BE(value);
    return bytes;
  };
  const data = (bytes) => Buffer.concat([word(bytes.length), bytes, Buffer.alloc(-bytes.length & 3)]);
  const hash = Buffer.from(certificate.fingerprint.replaceAll(":", ""), "hex");
  const body = Buffer.concat([word(1), word(6), word(2), data(Buffer.from(identifier)), word(4), word(-1), data(hash)]);
  return Buffer.concat([Buffer.from("fade0c00", "hex"), word(body.length + 8), body]);
}

/**
 * Replace the archive at `path` with one whose app is signed by `key`, a PEM private key. Nothing is replaced on failure.
 *
 * @param {{ path: string, key: string | undefined, certificate?: string, identifier?: string }} signing
 */
export function signMac({ path, key, certificate = CERTIFICATE, identifier = "rocks.m4.code" }) {
  if (!key) throw new Error("MAC_SIGNING_KEY must be set.");
  const identity = new X509Certificate(readFileSync(certificate));
  // `rcodesign` signs with a key that is not the certificate's without a word, and the app would not open.
  if (!identity.checkPrivateKey(createPrivateKey(key))) throw new Error("MAC_SIGNING_KEY is not the key of build/mac-certificate.pem.");

  // Beside the archive, so the finished one is moved into place in one step.
  const work = mkdtempSync(join(dirname(resolve(path)), ".sign-mac-"));
  try {
    const app = join(work, "app");
    const keyFile = join(work, "key.pem");
    writeFileSync(keyFile, key, { mode: 0o600 });
    mkdirSync(app);
    run("tar", ["-xzf", resolve(path), "-C", app]);
    const [name, ...others] = readdirSync(app);
    if (!name?.endsWith(".app") || others.length > 0) throw new Error(`${path} does not hold one app.`);
    // No timestamp: Apple's server would be asked once for every program in the app.
    run("rcodesign", ["sign", "--timestamp-url", "none", "--pem-file", keyFile, "--pem-file", certificate, name], app);
    // Anything else would sign without a word too, and permissions would be asked for again.
    const program = readFileSync(join(app, name, "Contents/MacOS", basename(name, ".app")));
    if (!program.includes(requirement(identifier, identity))) {
      throw new Error(`${name} was signed, but macOS would not know it as ${identifier} by this certificate.`);
    }
    run("tar", ["-czf", join(work, "signed.tar.gz"), name], app);
    renameSync(join(work, "signed.tar.gz"), path);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [path, ...others] = process.argv.slice(2);
  if (!path || others.length > 0) throw new Error("Name the one .app.tar.gz to sign.");
  signMac({ path, key: process.env.MAC_SIGNING_KEY });
  console.log(`Signed ${basename(path)} with m4code's certificate.`);
}
