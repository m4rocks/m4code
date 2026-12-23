//! Sessions in git worktrees. m4code makes a worktree with `git worktree add` in its own data folder, outside the
//! repository, so `git status` never lists it; a session moves into one by resuming there (see `app/switch.rs`). This
//! file holds the names, the folders, and making, finding and removing worktrees.

use std::path::{Path, PathBuf};

use git2::Repository;

use super::GitInfo;
use super::commit::{git, has_origin, origin_default_branch};
use crate::platform::path_key;

/// The folder in m4code's data folder that holds one folder of worktrees per repository.
const STORE: &str = "worktrees";
/// Marker file placed inside git's per-worktree admin dir (`<common>/worktrees/<id>/m4code-created`) when m4code
/// creates a worktree. Git removes the admin dir on `worktree remove` / `prune`, so provenance cleans itself up.
const CREATED_MARKER: &str = "m4code-created";

/// What a new worktree's branch starts from.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Base {
    /// Origin's default branch, fetched first; the current commit when there is no origin.
    #[default]
    Main,
    /// The commit the main checkout is on now.
    Current,
}

fn store() -> PathBuf {
    let data = crate::datadir::data_dir();
    // Git lists a worktree under its real path, and `block_of` matches folders by path. A data folder reached through a
    // link (macOS temp folders, a moved home) must be spelled the way git spells it.
    dunce::canonicalize(&data).unwrap_or(data).join(STORE)
}

/// Where the worktrees of one repository go: its name, so a person can tell the folders apart, and a hash of its path,
/// so two repositories with the same name don't share a folder.
fn repo_folder(main_checkout: &Path) -> PathBuf {
    let name = main_checkout.file_name().map_or_else(|| "repo".into(), |n| crate::datadir::safe_file_stem(&n.to_string_lossy()));
    // FNV-1a is fixed by definition, so a repository keeps its folder across m4code versions.
    let hash = path_key(main_checkout).bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
    store().join(format!("{name}-{:08x}", hash as u32))
}

pub fn folder(main_checkout: &Path, name: &str) -> PathBuf {
    repo_folder(main_checkout).join(name)
}

/// The name becomes a folder and a branch, so it is refused rather than rewritten when it holds anything else.
pub fn check_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Give the worktree a name.".into());
    }
    // A leading dash would be read as an option, and git refuses it in a branch name too.
    if name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') && !name.starts_with('-') {
        Ok(())
    } else {
        Err("Use letters, digits, - and _ in a worktree name, and don't start with -.".into())
    }
}

const ADJECTIVES: [&str; 16] = [
    "bright", "calm", "eager", "gentle", "happy", "keen", "lively", "mellow", "nimble", "proud", "quick", "quiet", "steady", "swift", "tidy", "warm",
];
const ANIMALS: [&str; 16] = [
    "badger", "crane", "falcon", "fox", "heron", "lynx", "marten", "otter", "owl", "panda", "robin", "seal", "stoat", "swan", "wolf", "wren",
];

/// A two-word name such as `bright-fox`, picked by `seed` and moved on until `taken` is false.
pub fn generate_name(seed: u128, taken: impl Fn(&str) -> bool) -> String {
    let combinations = (ADJECTIVES.len() * ANIMALS.len()) as u128;
    let start = seed % combinations;
    (0..combinations)
        .map(|step| {
            let pick = ((start + step) % combinations) as usize;
            format!("{}-{}", ADJECTIVES[pick / ANIMALS.len()], ANIMALS[pick % ANIMALS.len()])
        })
        .find(|name| !taken(name))
        // Every one of the 256 names is in use: a numbered one is not among them.
        .unwrap_or_else(|| format!("worktree-{start}"))
}

/// The main checkout a new worktree would branch from, or why there is none.
pub fn source(git: Option<&GitInfo>) -> Result<&Path, &'static str> {
    let git = git.ok_or("is not a git repository")?;
    if git.unborn {
        return Err("has no commits yet");
    }
    Ok(git.main_checkout())
}

/// What the top-bar pill calls the working tree that holds `cwd`: its folder name, or "main checkout".
pub fn label(git: &GitInfo, cwd: &Path) -> Option<String> {
    let folder = git.folder_of(cwd)?;
    if git.is_main(folder) {
        return Some("main checkout".into());
    }
    folder.file_name().map(|name| name.to_string_lossy().into_owned())
}

/// The repository's working trees as the top-bar menu lists them: the main checkout first, then the others by name.
pub fn folders(git: &GitInfo) -> Vec<&Path> {
    let main = git.main_checkout();
    let mut others: Vec<&Path> = std::iter::once(&git.root).chain(&git.worktrees).map(PathBuf::as_path).filter(|p| path_key(p) != path_key(main)).collect();
    others.sort_by_key(|p| path_key(p));
    std::iter::once(main).chain(others).collect()
}

/// Whether `folder` lives in m4code's own data-folder store for `main_checkout`.
pub fn in_store(main_checkout: &Path, folder: &Path) -> bool {
    folder.parent().is_some_and(|parent| path_key(parent) == path_key(&repo_folder(main_checkout)))
}

/// Whether m4code created `folder` (either marked in its git admin dir or stored in m4code's data folder).
/// Used to gate automatic merged-branch deletion and end-of-session removal prompts.
pub fn created_by_m4code(main_checkout: &Path, folder: &Path) -> bool {
    if path_key(folder) == path_key(main_checkout) {
        return false;
    }
    if in_store(main_checkout, folder) {
        return true;
    }
    Repository::open(folder)
        .ok()
        .filter(Repository::is_worktree)
        .is_some_and(|r| r.path().join(CREATED_MARKER).is_file())
}

/// A worktree folder in m4code's data folder, found by looking at the disk.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Stored {
    pub folder: PathBuf,
    /// The repository's main checkout; none when it is gone, was moved, or git no longer lists this folder.
    pub main_checkout: Option<PathBuf>,
}

/// Every worktree folder in m4code's data folder, by path. Blocking.
pub fn stored() -> Vec<Stored> {
    let subfolders = |parent: &Path| -> Vec<PathBuf> {
        std::fs::read_dir(parent).into_iter().flatten().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect()
    };
    let mut found: Vec<Stored> = subfolders(&store())
        .iter()
        .flat_map(|repo| subfolders(repo))
        .map(|folder| Stored { main_checkout: main_checkout_of(&folder).filter(|main| in_store(main, &folder)), folder })
        .collect();
    found.sort_by_key(|s| path_key(&s.folder));
    found
}

/// The main checkout of the repository a worktree folder belongs to, while both still exist.
pub(crate) fn main_checkout_of(folder: &Path) -> Option<PathBuf> {
    let common = Repository::open(folder).ok()?.commondir().parent()?.to_path_buf();
    common.is_dir().then_some(common)
}

/// Delete a folder from m4code's data folder that git no longer lists, which `remove` cannot handle. Blocking.
pub fn delete_unlisted(folder: &Path) -> Result<String, String> {
    // `Path::parent` takes `..` for a name, so `<store>/<repository>/..` would pass for a worktree and delete the store.
    let climbs = folder.components().any(|part| part == std::path::Component::ParentDir);
    let in_store = folder.parent().and_then(Path::parent).is_some_and(|p| path_key(p) == path_key(&store()));
    if climbs || !in_store {
        return Err(format!("{} is not in m4code's worktrees folder, so m4code leaves it alone.", folder.display()));
    }
    let name = folder.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    std::fs::remove_dir_all(folder).map_err(|e| format!("Could not delete {name}: {e}"))?;
    Ok(format!("Deleted the folder {name}."))
}

/// What removing a worktree throws away.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Leftovers {
    /// Changed or new files, which git refuses to delete without `--force`.
    pub files: usize,
    /// Commits that no remote branch has.
    pub unpushed: usize,
}

impl Leftovers {
    pub fn any(self) -> bool {
        self.files > 0 || self.unpushed > 0
    }
}

/// A typed name that names an existing worktree folder switches into it; one that only an existing branch has is
/// refused, so every branch in m4code's worktrees folder is one m4code made and removal may delete it once merged.
pub fn check_unused(main_checkout: &Path, name: &str) -> Result<(), String> {
    if folder(main_checkout, name).exists() || !branch_exists(main_checkout, name) {
        Ok(())
    } else {
        Err(format!("A branch called {name} already exists. Pick another name."))
    }
}

/// Where a name given by the model leads.
#[derive(Debug, PartialEq, Eq)]
pub struct Target {
    pub folder: PathBuf,
    /// The folder does not exist yet; switching makes it.
    pub new: bool,
}

/// What `wanted` names, seen from a session in `cwd`: `main`, a working tree of the repository by its folder name, or a
/// new name. Switching to the tree the session is in is an error: it would only restart the process.
pub fn resolve(git: &GitInfo, cwd: &Path, wanted: &str) -> Result<Target, String> {
    let wanted = wanted.trim();
    let listed = folders(git);
    let existing = if wanted.eq_ignore_ascii_case("main") { listed.first().copied() } else { listed.into_iter().skip(1).find(|f| f.file_name().is_some_and(|n| n.to_string_lossy() == wanted)) };
    let target = match existing {
        Some(folder) => Target { folder: folder.to_path_buf(), new: false },
        None => {
            check_name(wanted)?;
            let main = source(Some(git)).map_err(|why| format!("A new worktree can't be made: the project {why}."))?;
            check_unused(main, wanted)?;
            Target { folder: folder(main, wanted), new: true }
        }
    };
    if git.folder_of(cwd).is_some_and(|here| path_key(here) == path_key(&target.folder)) {
        return Err("This session is already in that worktree.".into());
    }
    Ok(target)
}

/// For `generate_name`: the folder or a local branch of that name exists.
pub fn name_taken(main_checkout: &Path) -> impl Fn(&str) -> bool + '_ {
    let repo = Repository::open(main_checkout).ok();
    move |name| folder(main_checkout, name).exists() || repo.as_ref().is_some_and(|r| r.find_branch(name, git2::BranchType::Local).is_ok())
}

fn branch_exists(main_checkout: &Path, name: &str) -> bool {
    Repository::open(main_checkout).is_ok_and(|r| r.find_branch(name, git2::BranchType::Local).is_ok())
}

/// Make the worktree `folder` on a new branch named like the folder, started from `base`. Blocking, and fetches from
/// origin for `Base::Main`.
pub fn add(main_checkout: &Path, folder: &Path, base: Base) -> Result<(), String> {
    let name = folder.file_name().map(|n| n.to_string_lossy().into_owned()).ok_or("the worktree has no name")?;
    let path = folder.to_string_lossy();
    let start = match base {
        Base::Main if has_origin(main_checkout) => {
            git(main_checkout, &["fetch", "origin"], None)?;
            origin_default_branch(main_checkout)?
        }
        _ => "HEAD".into(),
    };
    git(main_checkout, &["worktree", "add", "--no-track", "-b", &name, "--", &path, &start], None)?;
    if let Ok(repo) = Repository::open(folder)
        && repo.is_worktree()
    {
        let _ = std::fs::write(repo.path().join(CREATED_MARKER), "");
    }
    Ok(())
}

/// Changed and new files in a working tree, not counting anything under `.claude/`, which Claude Code keeps its own
/// files in. Blocking, and takes no `index.lock`.
pub fn uncommitted(folder: &Path) -> Result<usize, String> {
    let status = git(folder, &["--no-optional-locks", "status", "--porcelain"], None)?;
    Ok(status.lines().filter(|l| l.len() > 3 && !l[3..].trim_start_matches('"').starts_with(".claude/")).count())
}

/// Whether removing `folder` would lose nothing: no changed or new files (outside `.claude/`), and either
/// `pull_merged` or every commit on it is on the default branch, at origin or in the main checkout. Blocking.
pub fn merged(main_checkout: &Path, folder: &Path, pull_merged: bool) -> Result<bool, String> {
    if uncommitted(folder)? > 0 {
        return Ok(false);
    }
    if pull_merged {
        return Ok(true);
    }
    let main_head = git(main_checkout, &["rev-parse", "HEAD"], None)?.trim().to_string();
    let mut args = vec!["rev-list".to_string(), "--count".into(), "HEAD".into(), "--not".into(), main_head];
    args.extend(origin_default_branch(main_checkout));
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    Ok(git(folder, &args, None)?.trim() == "0")
}

/// Folders git ignores that an install or a build makes again: losing them with a worktree loses nothing.
const REMADE: &[&str] = &[
    "node_modules", "target", "dist", "build", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".cache", "coverage",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "venv", ".gradle", ".dart_tool", "Pods", "DerivedData",
];

/// What git ignores in the worktree `folder` that would be lost with it, such as an `.env.local`: `git status` calls
/// the folder clean and `git worktree remove` deletes these without asking. Leaves out what a build makes again, files
/// the main checkout holds the same copy of, and `.claude/`. Blocking.
pub fn ignored_only_here(main_checkout: &Path, folder: &Path) -> Result<Vec<String>, String> {
    let status = git(folder, &["--no-optional-locks", "status", "--porcelain", "-z", "--ignored"], None)?;
    Ok(status
        .split('\0')
        .filter_map(|entry| entry.strip_prefix("!! "))
        .filter(|path| {
            // Everything but the name of a file, whose own name says nothing about how it was made.
            let folders = path.rsplit_once('/').map_or("", |(folders, _)| folders);
            let remade = folders.split('/').any(|part| part == ".claude" || REMADE.contains(&part));
            let same = || std::fs::read(folder.join(path)).is_ok_and(|here| std::fs::read(main_checkout.join(path)).is_ok_and(|main| main == here));
            !remade && !path.ends_with(".DS_Store") && !same()
        })
        .map(str::to_string)
        .collect())
}

/// Blocking. Does not take `index.lock`, since Claude may be running git in the same folder.
pub fn leftovers(folder: &Path) -> Result<Leftovers, String> {
    let files = git(folder, &["--no-optional-locks", "status", "--porcelain"], None)?.lines().filter(|l| !l.trim().is_empty()).count();
    let unpushed = git(folder, &["rev-list", "--count", "HEAD", "--not", "--remotes"], None)?.trim().parse().unwrap_or(0);
    Ok(Leftovers { files, unpushed })
}

/// Remove a linked worktree, and its branch when m4code created it and the branch is fully merged. `discard` lets git
/// delete changed and new files. A Claude session that was just ended, and the programs it started, get `grace` to exit
/// before they count as still running. Returns a line for a toast. Blocking.
pub fn remove(main_checkout: &Path, folder: &Path, discard: bool, grace: std::time::Duration) -> Result<String, String> {
    if path_key(folder) == path_key(main_checkout) {
        return Err("Cannot remove the main checkout.".into());
    }
    let listing = git(main_checkout, &["worktree", "list", "--porcelain"], None)?;
    if block_of(&listing, folder).is_none() {
        return Err(format!("{} is not a linked worktree of this repository.", folder.display()));
    }
    let deadline = std::time::Instant::now() + grace;
    let name = folder.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let owned = created_by_m4code(main_checkout, folder);
    let default_branch = origin_default_branch(main_checkout).ok().and_then(|b| b.strip_prefix("origin/").map(str::to_string));
    let branch = git(folder, &["branch", "--show-current"], None).ok().map(|b| b.trim().to_string()).filter(|b| !b.is_empty());
    // A session that was ended leaves its lock behind. A lock set by anything else stays, and git then refuses.
    if let Some(reason) = lock_reason(&listing, folder).filter(|r| r.starts_with("claude session")) {
        if lock_pid(&reason).is_none_or(|pid| still_running(pid, grace)) {
            return Err(format!("A Claude session is still running in {name} ({reason})."));
        }
        git(main_checkout, &["worktree", "unlock", "--", &folder.to_string_lossy()], None)?;
    }
    let folder_in_use = delete_worktree(main_checkout, folder, discard, deadline)?;
    let mut message = match branch {
        None => format!("Removed worktree {name}."),
        Some(branch) if owned && default_branch.as_deref() != Some(branch.as_str()) => {
            match git(main_checkout, &["branch", "-d", "--", &branch], None) {
                Ok(_) => format!("Removed worktree {name} and its merged branch {branch}."),
                Err(_) => format!("Removed worktree {name}. The branch {branch} is kept: it has commits that are not merged."),
            }
        }
        Some(branch) => format!("Removed worktree {name}. The branch {branch} is kept."),
    };
    if folder_in_use {
        message.push_str(" Its folder is still in use by a program, such as a terminal or a tool Claude started. Delete it once that ends.");
    }
    Ok(message)
}

/// `git worktree remove`, tried again while programs that are shutting down still hold something in the folder. On
/// Windows git deletes the files and the registration first and the folder last, so a program running in the folder
/// makes it fail with "Permission denied" although the worktree is gone; then only the leftover folder is retried.
/// Returns whether that folder could not be deleted before the deadline.
fn delete_worktree(main_checkout: &Path, folder: &Path, discard: bool, deadline: std::time::Instant) -> Result<bool, String> {
    delete_worktree_with(folder, discard, deadline, |args| git(main_checkout, args, None))
}

fn delete_worktree_with(folder: &Path, discard: bool, deadline: std::time::Instant, mut run: impl FnMut(&[&str]) -> Result<String, String>) -> Result<bool, String> {
    let folder_arg = folder.to_string_lossy();
    let mut args = vec!["worktree", "remove"];
    if discard {
        args.push("--force");
    }
    args.extend(["--", &folder_arg]);
    loop {
        let Err(failure) = run(&args) else { return Ok(false) };
        // A failed lookup proves nothing about registration and must never authorize deleting files.
        let listing = run(&["worktree", "list", "--porcelain"]).map_err(|error| format!("{failure}; could not verify worktree removal: {error}"))?;
        if block_of(&listing, folder).is_none() {
            return Ok(!delete_leftover(folder, deadline));
        }
        if !is_busy(&failure) || std::time::Instant::now() >= deadline {
            return Err(failure);
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
}

/// Delete what git left of the folder; false when something still holds it at the deadline.
fn delete_leftover(folder: &Path, deadline: std::time::Instant) -> bool {
    loop {
        if !folder.exists() || std::fs::remove_dir_all(folder).is_ok() {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
}

/// The messages git and Windows give for a file or folder that a running program holds.
fn is_busy(failure: &str) -> bool {
    ["Permission denied", "being used by another process", "busy"].iter().any(|m| failure.contains(m))
}

fn still_running(pid: u32, grace: std::time::Duration) -> bool {
    let deadline = std::time::Instant::now() + grace;
    while crate::platform::process_running(pid) {
        if std::time::Instant::now() >= deadline {
            return true;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    false
}

/// The part of `git worktree list --porcelain` output that describes the worktree in `folder`, if git lists it.
fn block_of<'a>(porcelain: &'a str, folder: &Path) -> Option<&'a str> {
    porcelain.split("\n\n").find(|block| {
        block.lines().next().and_then(|line| line.strip_prefix("worktree ")).is_some_and(|path| path_key(Path::new(path)) == path_key(folder))
    })
}

/// The reason a worktree is locked (empty when none was given) in `git worktree list --porcelain` output.
fn lock_reason(porcelain: &str, folder: &Path) -> Option<String> {
    let line = block_of(porcelain, folder)?.lines().find(|l| *l == "locked" || l.starts_with("locked "))?;
    Some(line.strip_prefix("locked").unwrap_or_default().trim().to_string())
}

/// The process id in Claude Code's lock reason, `claude session <name> (pid <n>)`.
fn lock_pid(reason: &str) -> Option<u32> {
    reason.rsplit_once("(pid ")?.1.strip_suffix(')')?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deleting_a_folder_named_through_its_parent_is_refused() {
        let store = use_throwaway_data_folder();
        let (one, two) = (store.join("dots-a/wt"), store.join("dots-b/wt"));
        std::fs::create_dir_all(&one).unwrap();
        std::fs::create_dir_all(&two).unwrap();
        // Two parents up is the store by name, but the folder itself is the whole store. A missing middle folder keeps
        // this test from deleting anything on the code it guards against.
        let gone = store.join("dots-gone/..");
        assert!(delete_unlisted(&gone).unwrap_err().contains("worktrees folder"));
        assert!(one.is_dir() && two.is_dir());
        delete_unlisted(&one).unwrap();
        assert!(!one.exists() && two.is_dir());
    }


    const NO_WAIT: std::time::Duration = std::time::Duration::ZERO;

    fn use_throwaway_data_folder() -> PathBuf {
        crate::datadir::use_throwaway_folders().0.join(STORE)
    }

    fn repo_with_worktree(tmp: &Path) -> (PathBuf, PathBuf) {
        let main = dunce::canonicalize(tmp).unwrap().join("main");
        std::fs::create_dir_all(&main).unwrap();
        for args in [&["init", "-q", "-b", "main"][..], &["config", "user.email", "t@t"], &["config", "user.name", "t"], &["commit", "-q", "--allow-empty", "-m", "one"]] {
            git(&main, args, None).unwrap();
        }
        use_throwaway_data_folder();
        let folder = folder(&main, "fix");
        git(&main, &["worktree", "add", "-q", "-b", "worktree-fix", &folder.to_string_lossy()], None).unwrap();
        (main, folder)
    }

    #[test]
    fn a_failed_listing_never_authorizes_deleting_a_worktree() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("uncommitted.txt");
        std::fs::write(&file, "keep my work").unwrap();
        let result = delete_worktree_with(dir.path(), false, std::time::Instant::now(), |args| {
            if args[1] == "remove" {
                assert!(!args.contains(&"--force"));
                Err("worktree contains modified or untracked files".into())
            } else {
                Err("could not read repository".into())
            }
        });
        assert!(result.is_err());
        assert_eq!(std::fs::read_to_string(file).unwrap(), "keep my work");
    }

    #[test]
    fn only_m4codes_worktree_folders_are_in_store() {
        use_throwaway_data_folder();
        let main = Path::new("/p");
        let ours = folder(main, "fix");
        assert!(in_store(main, &ours));
        assert!(!in_store(main, Path::new("/p")));
        assert!(!in_store(main, Path::new("/p-feature")));
        assert!(!in_store(main, Path::new("/p/.claude/worktrees/fix")));
        assert!(!in_store(main, &ours.join("src")));
        assert!(!in_store(main, ours.parent().unwrap()));
        assert!(!in_store(Path::new("/q"), &ours));
    }

    #[test]
    fn a_worktree_is_merged_only_with_no_changed_files_and_its_commits_on_main_or_its_pull_request_merged() {
        let tmp = tempfile::tempdir().unwrap();
        let (main, folder) = repo_with_worktree(tmp.path());
        assert!(merged(&main, &folder, false).unwrap());

        git(&folder, &["commit", "-q", "--allow-empty", "-m", "work"], None).unwrap();
        assert!(!merged(&main, &folder, false).unwrap());
        assert!(merged(&main, &folder, true).unwrap());

        git(&main, &["merge", "-q", "--ff-only", "worktree-fix"], None).unwrap();
        assert!(merged(&main, &folder, false).unwrap());

        std::fs::create_dir_all(folder.join(".claude")).unwrap();
        std::fs::write(folder.join(".claude/settings.local.json"), "{}").unwrap();
        assert!(merged(&main, &folder, false).unwrap());
        std::fs::write(folder.join("new.txt"), "x").unwrap();
        assert!(!merged(&main, &folder, true).unwrap());
    }

    #[test]
    fn unmerged_commits_keep_the_branch_and_changed_files_need_discard() {
        let tmp = tempfile::tempdir().unwrap();
        let (main, folder) = repo_with_worktree(tmp.path());
        git(&folder, &["commit", "-q", "--allow-empty", "-m", "work"], None).unwrap();
        std::fs::write(folder.join("new.txt"), "x").unwrap();
        let refused = remove(&main, &folder, false, NO_WAIT).unwrap_err();
        assert!(refused.contains("untracked") || refused.contains("modified"), "{refused}");
        assert!(folder.exists());

        let message = remove(&main, &folder, true, NO_WAIT).unwrap();
        assert!(message.contains("branch worktree-fix is kept"), "{message}");
        assert!(!folder.exists());
        assert!(git(&main, &["rev-parse", "--verify", "-q", "worktree-fix"], None).is_ok());
    }

    #[test]
    fn main_checkout_and_unlisted_folders_are_never_removed_and_external_worktrees_keep_their_branch() {
        let tmp = tempfile::tempdir().unwrap();
        let (main, _) = repo_with_worktree(tmp.path());
        assert!(remove(&main, &main, true, NO_WAIT).unwrap_err().contains("main checkout"));
        assert!(main.exists());

        let not_wt = tmp.path().join("random-dir");
        std::fs::create_dir_all(&not_wt).unwrap();
        assert!(remove(&main, &not_wt, true, NO_WAIT).unwrap_err().contains("not a linked worktree"));
        assert!(not_wt.exists());

        let external = dunce::canonicalize(tmp.path()).unwrap().join("ext-wt");
        git(&main, &["worktree", "add", "-q", "-b", "ext-branch", &external.to_string_lossy()], None).unwrap();
        assert!(!created_by_m4code(&main, &external));
        let message = remove(&main, &external, false, NO_WAIT).unwrap();
        assert!(message.contains("branch ext-branch is kept"), "{message}");
        assert!(!external.exists());
        assert!(git(&main, &["rev-parse", "--verify", "-q", "ext-branch"], None).is_ok());
    }

    #[test]
    fn only_folders_in_the_data_folder_are_deleted_when_git_does_not_list_them() {
        let tmp = tempfile::tempdir().unwrap();
        let (_, folder) = repo_with_worktree(tmp.path());
        let elsewhere = tmp.path().join("main");
        assert!(delete_unlisted(&elsewhere).unwrap_err().contains("not in m4code's worktrees folder"));
        assert!(elsewhere.exists());
        assert!(delete_unlisted(&folder).is_ok() && !folder.exists());
    }

    #[test]
    fn someone_elses_lock_stays_and_git_refuses() {
        let tmp = tempfile::tempdir().unwrap();
        let (main, folder) = repo_with_worktree(tmp.path());
        git(&main, &["worktree", "lock", "--reason", "on a usb stick", &folder.to_string_lossy()], None).unwrap();
        assert!(remove(&main, &folder, true, NO_WAIT).unwrap_err().contains("locked"));
        assert!(folder.exists());
    }
}
