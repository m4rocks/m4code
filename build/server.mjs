/**
 * The Linux server package, `m4code-server_<version>_linux-<arch>.tar.gz`: the packed host, Node to run it, the terminal
 * module and one command, under a folder named `m4code-server`. What is built is unpacked and tried before it counts.
 *
 * It is built on the processor and the system it is for: the terminal module has no Linux prebuild, so it is the one the
 * install compiled here.
 *
 * `m4code-server [pair|update|service] …`. What the user passes comes first, so it wins over the default port.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** `m4code-server [pair|service] …`. What the user passes comes first, so it wins over the default port. */
const COMMAND = `#!/bin/sh
set -e
root=$(dirname "$(dirname "$(readlink -f "$0")")")
run() { exec "$root/node" "$root/out/host.mjs" "$@"; }
case "$1" in
  pair) shift; run --pair "$@" ;;
  update) shift; run --update "$@" ;;
  service)
    shift
    units="\${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    mkdir -p "$units"
    args=
    for arg in "$@"; do args="$args \\"$arg\\""; done
    # Some SSH logins, Tailscale's among them, do not say where the user's systemd listens.
    export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
    cat > "$units/m4code-server.service" <<UNIT
[Unit]
Description=m4code server

[Service]
ExecStart="$root/bin/m4code-server"$args
Restart=on-failure
TimeoutStopSec=20

[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload
    systemctl --user enable m4code-server
    systemctl --user restart m4code-server
    echo "m4code-server is running. To keep it running while you are signed out: loginctl enable-linger"
    ;;
  --version|--selfcheck) run "$@" ;;
  *) run --host "$@" --port 8734 ;;
esac
`;

function run(command, args, options = {}) {
  const done = spawnSync(command, args, { encoding: "utf8", ...options });
  if (done.status !== 0) throw new Error(`\`${command} ${args.join(" ")}\` failed: ${done.error?.message ?? done.stderr + done.stdout}`);
  return done.stdout;
}

async function download(url) {
  const answer = await fetch(url);
  if (!answer.ok) throw new Error(`${url} answered ${answer.status}.`);
  return Buffer.from(await answer.arrayBuffer());
}

/** The official build of the Node running this, checked against its published sum, with the license it must ship with. */
async function addNode(folder, work) {
  const name = `node-v${process.versions.node}-linux-${process.arch}`;
  const base = `https://nodejs.org/dist/v${process.versions.node}`;
  const [archive, sums] = await Promise.all([download(`${base}/${name}.tar.xz`), download(`${base}/SHASUMS256.txt`)]);
  const sum = createHash("sha256").update(archive).digest("hex");
  if (!sums.toString().split("\n").includes(`${sum}  ${name}.tar.xz`)) throw new Error(`${name}.tar.xz does not match its published sum.`);
  const file = join(work, `${name}.tar.xz`);
  writeFileSync(file, archive);
  run("tar", ["-xJf", file, "-C", work, `${name}/bin/node`, `${name}/LICENSE`]);
  cpSync(join(work, name, "bin/node"), join(folder, "node"));
  cpSync(join(work, name, "LICENSE"), join(folder, "node.LICENSE"));
}

/** Starts the packaged host on a data folder of its own and pairs with it, as someone who unpacked it would. */
async function trial(archive, version, work) {
  run("tar", ["-xzf", archive, "-C", work]);
  const command = join(work, "m4code-server/bin/m4code-server");
  const said = run(command, ["--version"]).trim();
  if (said !== `m4code ${version}`) throw new Error(`The package calls itself "${said}", not version ${version}.`);
  run(command, ["--selfcheck"]);
  const data = join(work, "data");
  // Set, so the trial never repoints this machine's Tailscale HTTPS address.
  const env = { ...process.env, M4CODE_ACP_SERVER: "" };
  const host = spawn(command, ["--data", data, "--port", "0"], { env, stdio: ["ignore", "pipe", "inherit"] });
  try {
    const exited = once(host, "exit").then(([code]) => {
      throw new Error(`The packaged host ended with ${code} before it listened.`);
    });
    await Promise.race([once(host.stdout, "data"), exited]);
    exited.catch(() => undefined);
    const paired = run(command, ["pair", "--data", data], { env, timeout: 60_000 });
    if (!/^Pairing code: \d{6} /.test(paired)) throw new Error(`Pairing printed no code: ${paired}`);
  } finally {
    host.kill("SIGTERM");
    if (host.exitCode === null) await once(host, "exit");
  }
}

/** Packs what `vp pack` left in `out/` into `release/`. */
export async function packServer({ root, version }) {
  if (process.platform !== "linux") throw new Error("A server package can only be built on Linux.");
  const terminal = realpathSync(join(root, "node_modules/node-pty"));
  if (!existsSync(join(terminal, "build/Release/pty.node"))) throw new Error("node-pty was not compiled. Run `vp install` again.");

  const work = mkdtempSync(join(tmpdir(), "m4code-server-"));
  try {
    const folder = join(work, "staging/m4code-server");
    mkdirSync(join(folder, "bin"), { recursive: true });
    mkdirSync(join(folder, "out"));
    // Everything packed but the desktop shell's two entries.
    for (const file of readdirSync(join(root, "out"))) {
      if (file !== "main.mjs" && file.endsWith(".mjs")) cpSync(join(root, "out", file), join(folder, "out", file));
    }
    for (const part of ["package.json", "LICENSE", "lib", "build/Release/pty.node"]) {
      cpSync(join(terminal, part), join(folder, "node_modules/node-pty", part), { recursive: true });
    }
    cpSync(join(root, "LICENSE"), join(folder, "LICENSE"));
    writeFileSync(join(folder, "bin/m4code-server"), COMMAND);
    chmodSync(join(folder, "bin/m4code-server"), 0o755);
    await addNode(folder, work);

    const name = `m4code-server_${version}_linux-${process.arch}.tar.gz`;
    const release = join(root, "release");
    mkdirSync(release, { recursive: true });
    const archive = join(release, name);
    run("tar", ["-czf", archive, "-C", join(work, "staging"), "m4code-server"]);
    const unpacked = join(work, "trial");
    mkdirSync(unpacked);
    await trial(archive, version, unpacked);
    writeFileSync(`${archive}.sha256`, `${createHash("sha256").update(readFileSync(archive)).digest("hex")}  ${name}\n`);
    console.log(`Packed and tried release/${name}.`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
