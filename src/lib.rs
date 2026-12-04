//! m4code library root — compiled for both the native desktop binary and the wasm web client.

pub mod app;
pub mod datadir;
pub mod files;
pub mod git;
pub mod github;
pub mod harness;
pub mod lsp;
pub mod mcp;
pub mod panels;
pub mod platform;
pub mod priority;
pub mod remote;
#[cfg(all(test, feature = "screenshots"))]
mod screenshots;
pub mod shell;
pub mod skills;
pub mod store;
#[cfg(native)]
pub mod terminal;
#[cfg(not(native))]
#[path = "terminal/web.rs"]
pub mod terminal;
pub mod thread;
pub mod updater;
pub mod visual;

#[cfg(all(test, native))]
mod icon_tests {
    use gpui::AssetSource;
    use gpui_kit::assets::IconName;

    fn kebab(name: &str) -> String {
        let mut out = String::new();
        let mut prev: Option<char> = None;
        for c in name.chars() {
            if (c.is_ascii_uppercase() && prev.is_some()) || (c.is_ascii_digit() && prev.is_some_and(|p| p.is_ascii_alphabetic())) {
                out.push('-');
            }
            out.push(c.to_ascii_lowercase());
            prev = Some(c);
        }
        out
    }

    fn sources(dir: &std::path::Path, out: &mut String) {
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            let path = e.path();
            if path.is_dir() {
                sources(&path, out);
            } else if path.extension().is_some_and(|x| x == "rs") {
                out.push_str(&std::fs::read_to_string(path).unwrap());
            }
        }
    }

    #[test]
    fn every_icon_the_app_uses_is_embedded() {
        let mut code = String::new();
        sources(std::path::Path::new("src"), &mut code);
        let dir = IconName::Search.path().to_string();
        let dir = dir.rsplit_once('/').map_or("", |(d, _)| d).to_string();
        let mut used = 0;
        for (i, _) in code.match_indices("IconName::") {
            let ident: String = code[i + 10..].chars().take_while(|c| c.is_ascii_alphanumeric()).collect();
            if ident.is_empty() {
                continue; // this test's own pattern
            }
            let path = format!("{dir}/{}.svg", kebab(&ident));
            assert!(crate::shell::Assets.load(&path).unwrap().is_some(), "{ident} ({path}) is used but missing from icon_assets!");
            used += 1;
        }
        assert!(used > 20, "found only {used} icon uses; the scan is broken");
    }
}

#[cfg(all(test, native))]
mod source_tests {
    /// A NUL byte in a source file makes git treat it as binary, hiding it from diffs and blame.
    #[test]
    fn no_source_file_holds_a_nul_byte() {
        fn walk(dir: &std::path::Path, bad: &mut Vec<std::path::PathBuf>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, bad);
                } else if path.extension().is_some_and(|e| e == "rs") && std::fs::read(&path).unwrap().contains(&0) {
                    bad.push(path);
                }
            }
        }
        let mut bad = vec![];
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        walk(&root.join("src"), &mut bad);
        walk(&root.join("protocol").join("src"), &mut bad);
        assert!(bad.is_empty(), "NUL byte in {bad:?}; write '\\0' instead");
    }

    /// Every color comes from `panels::theme`, so the app can be restyled in one place. A literal color anywhere else
    /// (`hsla(0x..)`, `rgb(0x..)`, `gpui::hsla(0.0, ..)`, a `u32` color constant) is a hardcoded color.
    #[test]
    fn no_color_literals_outside_the_theme() {
        fn literal(line: &str) -> bool {
            let code = line.split("//").next().unwrap_or_default();
            let compact: String = code.split('"').step_by(2).flat_map(str::chars).filter(|c| !c.is_whitespace()).collect();
            let constructors = ["hsla(", "rgb(", "rgba(", "hex(", "hexa("];
            let called_with_literal = constructors.iter().any(|f| {
                compact.match_indices(f).any(|(at, _)| {
                    let before = compact[..at].chars().next_back();
                    let arg = compact[at + f.len()..].chars().next();
                    !before.is_some_and(|c| c.is_alphanumeric() || c == '_') && arg.is_some_and(|c| c.is_ascii_digit())
                })
            });
            let color_const = compact.contains(":u32=0x") && compact.split(":u32=0x").nth(1).is_some_and(|hex| hex.chars().take_while(char::is_ascii_hexdigit).count() >= 6);
            called_with_literal || color_const
        }
        fn walk(dir: &std::path::Path, theme: &std::path::Path, bad: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, theme, bad);
                } else if path.extension().is_some_and(|e| e == "rs") && path != theme {
                    let text = std::fs::read_to_string(&path).unwrap();
                    for (i, line) in text.lines().enumerate() {
                        if literal(line) {
                            bad.push(format!("{}:{}: {}", path.display(), i + 1, line.trim()));
                        }
                    }
                }
            }
        }
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut bad = vec![];
        walk(&src, &src.join("panels").join("theme.rs"), &mut bad);
        assert!(bad.is_empty(), "add a token to panels::theme::Theme instead of a literal color:\n{}", bad.join("\n"));
    }

    /// Every loader uses `panels::ui::spinner::spinner` so it actually rotates; a bare `IconName::LoaderCircle`
    /// elsewhere draws a frozen spinner.
    #[test]
    fn no_static_loader_circle_outside_spinner() {
        let needle = concat!("IconName::", "LoaderCircle");
        fn walk(dir: &std::path::Path, spinner: &std::path::Path, needle: &str, bad: &mut Vec<String>) {
            for entry in std::fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, spinner, needle, bad);
                } else if path.extension().is_some_and(|e| e == "rs") && path != spinner {
                    let text = std::fs::read_to_string(&path).unwrap();
                    for (i, line) in text.lines().enumerate() {
                        if line.split("//").next().unwrap_or_default().contains(needle) {
                            bad.push(format!("{}:{}: {}", path.display(), i + 1, line.trim()));
                        }
                    }
                }
            }
        }
        let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut bad = vec![];
        walk(&src, &src.join("panels").join("ui").join("spinner.rs"), needle, &mut bad);
        assert!(bad.is_empty(), "use panels::ui::spinner::spinner instead of {needle}:\n{}", bad.join("\n"));
    }

    /// The unit tests share one environment for the whole run (`M4CODE_DATA_DIR` and the rest), and a headless test
    /// that changes it moves theirs while they read it (#149). Headless tests take `datadir::own_folder` or
    /// `datadir::use_throwaway_folders`.
    #[test]
    fn headless_tests_leave_the_environment_alone() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/app/headless");
        let needle = "env::set_var(";
        let bad: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| std::fs::read_to_string(p).unwrap().contains(needle))
            .collect();
        assert!(bad.is_empty(), "{bad:?} change the environment; use datadir::own_folder instead");
    }
}
