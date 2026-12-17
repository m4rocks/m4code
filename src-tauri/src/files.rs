//! Project file tree walk and fuzzy path ranking for quick open and `@` file search.

use std::path::{Path, PathBuf};

use git2::Repository;

#[derive(Clone, Debug, PartialEq)]
pub struct Node {
    pub path: PathBuf,
    pub name: String,
    pub children: Option<Vec<Node>>,
}

pub struct Listing {
    pub root: PathBuf,
    pub nodes: Vec<Node>,
    pub at_limit: bool,
}

/// List `root`, at most `limit` entries, skipping `.git` and git-ignored paths (including nested repos).
pub fn list(root: &Path, limit: usize) -> Listing {
    let root = dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let outer = Repository::discover(&root).ok().and_then(Repo::new);
    let mut budget = limit;
    let nodes = walk(&root, outer.as_ref(), &mut budget);
    Listing { root, nodes, at_limit: budget == 0 }
}

struct Repo {
    repo: Repository,
    workdir: PathBuf,
}

impl Repo {
    fn new(repo: Repository) -> Option<Self> {
        Some(Repo { workdir: repo.workdir()?.to_path_buf(), repo })
    }

    fn at(dir: &Path) -> Option<Self> {
        dir.join(".git").exists().then(|| Repository::open(dir).ok().and_then(Repo::new)).flatten()
    }

    fn ignores(&self, path: &Path) -> bool {
        path.strip_prefix(&self.workdir).is_ok_and(|rel| self.repo.is_path_ignored(rel).unwrap_or(false))
    }
}

fn walk(dir: &Path, repo: Option<&Repo>, budget: &mut usize) -> Vec<Node> {
    let Ok(read) = std::fs::read_dir(dir) else { return vec![] };
    let mut entries: Vec<(PathBuf, String, bool)> = read
        .flatten()
        .map(|e| (e.path(), e.file_name().to_string_lossy().into_owned(), e.file_type().is_ok_and(|t| t.is_dir())))
        .filter(|(path, name, _)| name != ".git" && !repo.is_some_and(|r| r.ignores(path)))
        .collect();
    entries.sort_by_cached_key(|(_, name, is_dir)| (!is_dir, name.to_lowercase()));
    let mut nodes = Vec::new();
    for (path, name, is_dir) in entries {
        if *budget == 0 {
            break;
        }
        *budget -= 1;
        if !is_dir {
            nodes.push(Node { path, name, children: None });
            continue;
        }
        let inner = Repo::at(&path);
        let children = walk(&path, inner.as_ref().or(repo), budget);
        nodes.push(Node { path, name, children: Some(children) });
    }
    nodes
}

pub fn files_of(nodes: &[Node]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    for n in nodes {
        match &n.children {
            Some(children) => out.extend(files_of(children)),
            None => out.push(n.path.clone()),
        }
    }
    out
}

/// Fuzzy-rank relative `/`-separated paths against `query`, returning up to `limit` indices.
pub fn rank_paths(query: &str, paths: &[String], limit: usize) -> Vec<usize> {
    let query: Vec<char> = query.to_lowercase().chars().filter(|c| !c.is_whitespace()).collect();
    let mut scored: Vec<(i64, usize)> = paths.iter().enumerate().filter_map(|(i, p)| fuzzy_score(&query, p).map(|s| (s, i))).collect();
    scored.sort_by_key(|(score, i)| (std::cmp::Reverse(*score), paths[*i].len(), *i));
    scored.into_iter().take(limit).map(|(_, i)| i).collect()
}

fn fuzzy_score(query: &[char], path: &str) -> Option<i64> {
    let lower: Vec<char> = path.to_lowercase().chars().collect();
    let name_start = lower.iter().rposition(|c| *c == '/').map_or(0, |i| i + 1);
    let (mut score, mut at, mut prev) = (0i64, 0usize, None::<usize>);
    for q in query {
        let found = at + lower[at..].iter().position(|c| c == q)?;
        score += 1 + if found >= name_start { 4 } else { 0 } + if prev.is_some_and(|p| p + 1 == found) { 3 } else { 0 };
        prev = Some(found);
        at = found + 1;
    }
    Some(score)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_folders_first_without_ignored_files_or_git() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        Repository::init(root).unwrap();
        std::fs::write(root.join(".gitignore"), "target/\n*.log\n").unwrap();
        std::fs::create_dir_all(root.join("target")).unwrap();
        std::fs::write(root.join("target/out"), "").unwrap();
        std::fs::write(root.join("debug.log"), "").unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/main.rs"), "").unwrap();
        std::fs::write(root.join("README.md"), "").unwrap();

        let names: Vec<String> = list(root, 100).nodes.into_iter().map(|n| n.name).collect();
        assert_eq!(names, ["src", ".gitignore", "README.md"]);
    }

    #[test]
    fn rank_paths_prefers_filename_and_contiguous_matches() {
        let paths = ["src/a/b/c.ts", "src/abc.ts", "other/x.ts"].map(String::from);
        assert_eq!(rank_paths("abc", &paths, 10), [1, 0]);
    }
}
