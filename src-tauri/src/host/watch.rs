//! Live file changes: every project root is watched, and a debounced `FilesChanged` event tells clients which paths
//! moved, so an editor or a change list refreshes without polling.
//!
//! A build touches thousands of files in a row, so a burst is gathered into one event per root. The paths a client
//! never shows — `.git` itself and whatever the repository ignores — are dropped here rather than sent and filtered
//! again in every window.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use notify::{RecursiveMode, Watcher};

use super::Host;
use crate::protocol::Event;

/// How long a burst is gathered before it is published.
const DEBOUNCE: Duration = Duration::from_millis(250);

/// How often the project list is read again, so a project added or removed starts or stops being watched.
const REWATCH: Duration = Duration::from_secs(10);

/// Paths per event. A burst wider than this is a change to the whole tree, and the client reloads the root instead.
const MAX_PATHS: usize = 200;

/// Event batches the watcher may queue while one is being published. Past this the queue is not grown: the flag says
/// the whole tree changed, which is cheaper to report than the paths themselves.
const QUEUE: usize = 4096;

/// Start watching the project roots. The watcher stops when the host does; nothing here needs a handle to stop it,
/// because the thread ends with the process.
pub fn start(host: Arc<Host>) {
    let spawned = std::thread::Builder::new().name("files-watch".into()).spawn(move || run(host));
    if let Err(error) = spawned {
        tracing::warn!("live file changes are off: {error}");
    }
}

/// One watched root and the ignore rules that apply under it. `root` is the path as the project was added, which is
/// what events name; `real` is where it resolves, which is what the OS reports changes under (on macOS `/var` is
/// `/private/var`) and what git's work tree is.
struct Watched {
    root: PathBuf,
    real: PathBuf,
    rules: Ignored,
}

impl Watched {
    fn new(root: PathBuf) -> Self {
        let real = dunce::canonicalize(&root).unwrap_or_else(|_| root.clone());
        Self { rules: Ignored::at(&real), real, root }
    }

    /// `path` relative to this root, under either spelling of it.
    fn relative<'a>(&self, path: &'a Path) -> Option<&'a Path> {
        path.strip_prefix(&self.real).or_else(|_| path.strip_prefix(&self.root)).ok()
    }
}

fn run(host: Arc<Host>) {
    let (tx, rx) = std::sync::mpsc::sync_channel::<notify::Event>(QUEUE);
    let flooded = Arc::new(AtomicBool::new(false));
    let tripped = flooded.clone();
    let handler = move |result: notify::Result<notify::Event>| {
        let Ok(event) = result else { return };
        // Reads change nothing a client draws, and a busy host opens plenty of them.
        if event.kind.is_access() {
            return;
        }
        if tx.try_send(event).is_err() {
            tripped.store(true, Ordering::Relaxed);
        }
    };
    let mut watcher = match notify::recommended_watcher(handler) {
        Ok(watcher) => watcher,
        Err(error) => {
            tracing::warn!("live file changes are off: {error}");
            return;
        }
    };
    let mut watched: Vec<Watched> = Vec::new();
    watch_projects(&host, &mut watcher, &mut watched);
    let mut pending: BTreeMap<PathBuf, BTreeSet<String>> = BTreeMap::new();
    let mut publish_at: Option<Instant> = None;
    let mut rewatch_at = Instant::now() + REWATCH;
    loop {
        let due = publish_at.map_or(rewatch_at, |publish_at| publish_at.min(rewatch_at));
        let wait = due.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
        match rx.recv_timeout(wait) {
            Ok(event) => {
                collect(&event, &watched, &mut pending);
                publish_at.get_or_insert_with(|| Instant::now() + DEBOUNCE);
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => return,
        }
        let now = Instant::now();
        if publish_at.is_some_and(|publish_at| now >= publish_at) {
            publish_at = None;
            if flooded.swap(false, Ordering::Relaxed) {
                // Past the queue's size, not even the paths are known: every root is reported as wholly changed.
                publish_all(&host, &watched);
                pending.clear();
            } else {
                publish(&host, &mut pending);
            }
        }
        if now >= rewatch_at {
            rewatch_at = now + REWATCH;
            watch_projects(&host, &mut watcher, &mut watched);
        }
    }
}

/// Watch every project root, and stop watching the ones that are gone.
fn watch_projects(host: &Host, watcher: &mut impl Watcher, watched: &mut Vec<Watched>) {
    let roots: Vec<PathBuf> = host.db.projects().into_iter()
        .map(|project| PathBuf::from(project.path))
        .filter(|root| root.is_dir())
        .collect();
    watched.retain(|watching| {
        let kept = roots.iter().any(|root| same(root, &watching.root));
        if !kept {
            let _ = watcher.unwatch(&watching.root);
        }
        kept
    });
    for root in roots {
        if watched.iter().any(|watching| same(&root, &watching.root)) {
            continue;
        }
        // A root that vanished between the query and now is only missing until the next pass.
        if watcher.watch(&root, RecursiveMode::Recursive).is_ok() {
            watched.push(Watched::new(root));
        }
    }
}

/// Whether two roots are the same folder, however the client spelled it.
fn same(left: &Path, right: &Path) -> bool {
    crate::platform::path_key(left) == crate::platform::path_key(right)
}

/// The paths one batch changed, relative to the root they are under, ignoring `.git` and what the repository ignores.
fn collect(event: &notify::Event, watched: &[Watched], pending: &mut BTreeMap<PathBuf, BTreeSet<String>>) {
    for path in &event.paths {
        let Some((watching, relative)) =
            watched.iter().find_map(|watching| watching.relative(path).map(|relative| (watching, relative)))
        else {
            continue;
        };
        if relative.as_os_str().is_empty() || hidden(&watching.real.join(relative), &watching.rules) {
            continue;
        }
        pending.entry(watching.root.clone()).or_default().insert(relative.to_string_lossy().replace('\\', "/"));
    }
}

/// Whether `path` is one a client never draws: git's own bookkeeping, or a file the repository ignores.
fn hidden(path: &Path, rules: &Ignored) -> bool {
    path.components().any(|part| part.as_os_str() == ".git") || rules.hides(path)
}

/// Publish what changed, one event per root.
fn publish(host: &Host, pending: &mut BTreeMap<PathBuf, BTreeSet<String>>) {
    for (root, paths) in std::mem::take(pending) {
        let paths: Vec<String> = paths.into_iter().take(MAX_PATHS).collect();
        host.publish(Event::FilesChanged { root: root.to_string_lossy().into_owned(), paths });
    }
}

/// Report every watched root as changed, for a burst too wide to list.
fn publish_all(host: &Host, watched: &[Watched]) {
    for watching in watched {
        host.publish(Event::FilesChanged { root: watching.root.to_string_lossy().into_owned(), paths: Vec::new() });
    }
}

/// One root's repository, if it has one, read once when the root starts being watched: `is_path_ignored` walks up for
/// every path it is asked about, which is too much to repeat for every file a build writes.
struct Ignored {
    repo: Option<(git2::Repository, PathBuf)>,
}

impl Ignored {
    fn at(root: &Path) -> Self {
        let Some(repo) = git2::Repository::discover(root).ok() else { return Self { repo: None } };
        // A bare repository ignores nothing: there are no files to show.
        let Some(workdir) = repo.workdir().map(Path::to_path_buf) else { return Self { repo: None } };
        Self { repo: Some((repo, workdir)) }
    }

    /// As in `files::list`: a path outside the work tree is never ignored.
    fn hides(&self, path: &Path) -> bool {
        self.repo.as_ref().is_some_and(|(repo, workdir)| {
            path.strip_prefix(workdir).is_ok_and(|relative| repo.is_path_ignored(relative).unwrap_or(false))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::Published;

    /// A host on a temp data folder with one project: `project`.
    fn host_with_project() -> (Arc<Host>, tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let host = Host::open(dir.path().join("data")).unwrap();
        host.db.add_project(&project.to_string_lossy(), "project", true).unwrap();
        (host, dir, project)
    }

    fn watched(project: &Path) -> Vec<Watched> {
        vec![Watched::new(project.to_path_buf())]
    }

    fn batch(paths: &[PathBuf]) -> notify::Event {
        paths.iter().cloned().fold(notify::Event::new(notify::EventKind::Any), |event, path| event.add_path(path))
    }

    #[test]
    fn a_changed_file_is_reported_relative_to_its_root_and_git_is_not() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path();
        std::fs::write(project.join("hello.txt"), "hi").unwrap();
        let mut pending = BTreeMap::new();
        collect(&batch(&[project.join("src").join("main.rs"), project.join(".git").join("HEAD"), project.join("hello.txt")]), &watched(project), &mut pending);
        let paths: Vec<String> = pending.into_values().flatten().collect();
        assert_eq!(paths, vec!["hello.txt".to_string(), "src/main.rs".to_string()], "git's own files are dropped");
    }

    #[test]
    fn a_gitignored_file_is_not_reported() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path();
        git2::Repository::init(project).unwrap();
        std::fs::write(project.join(".gitignore"), "target/\n").unwrap();
        std::fs::create_dir_all(project.join("target")).unwrap();
        let mut pending = BTreeMap::new();
        collect(&batch(&[project.join("target").join("build.o"), project.join("kept.txt")]), &watched(project), &mut pending);
        let paths: Vec<String> = pending.into_values().flatten().collect();
        assert_eq!(paths, vec!["kept.txt".to_string()]);
    }

    /// macOS reports changes under `/private/var` for a project added as `/var/...`; a symlinked root is the same case.
    #[cfg(unix)]
    #[test]
    fn a_root_reached_through_a_symlink_matches_what_the_os_reports() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        std::fs::create_dir_all(real.join("target")).unwrap();
        let real = dunce::canonicalize(&real).unwrap();
        git2::Repository::init(&real).unwrap();
        std::fs::write(real.join(".gitignore"), "target/\n").unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let mut pending = BTreeMap::new();
        collect(&batch(&[real.join("target").join("build.o"), real.join("kept.txt"), link.join("also.txt")]), &watched(&link), &mut pending);
        assert_eq!(pending.keys().collect::<Vec<_>>(), vec![&link], "events name the root as it was added");
        let paths: Vec<String> = pending.into_values().flatten().collect();
        assert_eq!(paths, vec!["also.txt".to_string(), "kept.txt".to_string()]);
    }

    #[test]
    fn a_wide_burst_is_capped() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path();
        let written: Vec<PathBuf> = (0..MAX_PATHS + 20).map(|n| project.join(format!("f{n}.rs"))).collect();
        let mut pending = BTreeMap::new();
        collect(&batch(&written), &watched(project), &mut pending);
        let host = Host::open(dir.path().join("data")).unwrap();
        let mut events = host.subscribe();
        publish(&host, &mut pending);
        let Ok(Published { event: Event::FilesChanged { paths, .. }, .. }) = events.try_recv() else { panic!("no event") };
        assert_eq!(paths.len(), MAX_PATHS);
        assert!(pending.is_empty(), "what was published is no longer pending");
    }

    /// The event a written file makes, taken from a live watch. Registration races the write, so the write is
    /// repeated until the watcher reports it.
    #[tokio::test]
    async fn a_written_file_reaches_the_host() {
        let (host, _dir, project) = host_with_project();
        let mut events = host.subscribe();
        start(host.clone());
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        let mut seen: Option<Vec<String>> = None;
        while seen.is_none() && tokio::time::Instant::now() < deadline {
            std::fs::write(project.join("hello.txt"), "hi").unwrap();
            let waited = tokio::time::timeout(Duration::from_millis(250), events.recv()).await;
            if let Ok(Ok(published)) = waited
                && let Event::FilesChanged { root, paths } = published.event
                && Path::new(&root) == project
                && paths.iter().any(|path| path == "hello.txt")
            {
                seen = Some(paths);
            }
        }
        assert!(seen.is_some(), "the write was never reported");
    }
}
