//! Embeds the app icon and version info into the Windows executable.

fn main() {
    println!("cargo:rerun-if-changed=assets/m4code.ico");
    println!("cargo:rerun-if-changed=web/placeholder/index.html");
    let web_dir = if std::path::Path::new("web/dist/index.html").is_file() {
        println!("cargo:rerun-if-changed=web/dist/index.html");
        "web/dist"
    } else {
        "web/placeholder"
    };
    println!("cargo:rustc-env=M4CODE_WEB_DIST={web_dir}");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("assets/m4code.ico");
        res.set("ProductName", "m4code");
        res.set("FileDescription", "m4code - Claude Code workspace");
        if let Err(e) = res.compile() {
            // Never fail the build over cosmetics (e.g. no resource compiler on this machine).
            println!("cargo:warning=could not embed icon: {e}");
        }
    }
}
