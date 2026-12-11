pub mod glob;
pub mod grep;
use std::collections::{HashSet, VecDeque};
use std::borrow::Cow;
use std::ffi::OsString;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use globset::{Glob, GlobMatcher};
use ignore::gitignore::{Gitignore, GitignoreBuilder};

use crate::instance::sandbox::path::{
    ResolvedDirectory, ResolvedMetadata, ResolvedPath, normalize_requested_path,
};
use crate::tool::file::{authorize, requested_path, resolve_existing};
use crate::tool::{ToolCall, ToolError};

#[derive(Clone)]
pub struct DiscoveredEntry {
    pub display: String,
    pub resolved: ResolvedPath,
    pub entry_type: &'static str,
}

#[derive(Clone)]
pub struct DiscoveryCursor {
    pending: VecDeque<QueuedDiscoverySource>,
    seen: HashSet<String>,
}

#[derive(Clone)]
struct QueuedDiscoverySource {
    spec: String,
    source: DiscoverySource,
}

#[derive(Clone)]
enum DiscoverySource {
    Single(Option<DiscoveredEntry>),
    Walk(WalkState),
}

#[derive(Clone)]
struct WalkState {
    root: ResolvedPath,
    display_root: String,
    matcher: Option<Arc<GlobMatcher>>,
    hidden: bool,
    gitignore: bool,
    max_depth: Option<usize>,
    frames: VecDeque<WalkFrame>,
}

#[derive(Clone)]
struct WalkFrame {
    directory: ResolvedDirectory,
    relative_directory: PathBuf,
    names: Arc<Vec<OsString>>,
    index: usize,
    ignore_stack: Vec<ScopedGitignore>,
}

#[derive(Clone)]
struct ScopedGitignore {
    matcher: Arc<Gitignore>,
    /// Path from the ignore file's directory to the search root (empty for in-root ignore files).
    prefix: PathBuf,
}

impl DiscoveryCursor {
    pub fn new(
        call: &ToolCall,
        specs: &[String],
        hidden: bool,
        gitignore: bool,
    ) -> Result<Self, ToolError> {
        Self::bounded(call, specs, hidden, gitignore, None)
    }

    pub fn bounded(
        call: &ToolCall,
        specs: &[String],
        hidden: bool,
        gitignore: bool,
        max_depth: Option<usize>,
    ) -> Result<Self, ToolError> {
        call.check_cancelled()?;
        if specs.is_empty() {
            return Err(ToolError::new(
                "tool.invalidArguments",
                "paths cannot be empty",
            ));
        }
        let mut pending = VecDeque::with_capacity(specs.len());
        for spec in specs {
            call.check_cancelled()?;
            #[cfg(windows)]
            let spec = spec.replace('\\', "/");
            let spec = normalize_requested_path(spec.as_str())?;
            requested_path(call, &spec)?;
            pending.push_back(QueuedDiscoverySource {
                source: prepare_source(call, &spec, hidden, gitignore, max_depth)?,
                spec,
            });
        }
        Ok(Self {
            pending,
            seen: HashSet::new(),
        })
    }

    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }

    pub fn unreached_specs(&self, include_front: bool) -> Vec<String> {
        self.pending
            .iter()
            .skip(usize::from(!include_front))
            .map(|entry| entry.spec.clone())
            .collect()
    }

    pub fn next(&mut self, call: &ToolCall) -> Result<Option<DiscoveredEntry>, ToolError> {
        loop {
            call.check_cancelled()?;
            let Some(queued) = self.pending.front_mut() else {
                return Ok(None);
            };
            let next = match &mut queued.source {
                DiscoverySource::Single(entry) => entry.take(),
                DiscoverySource::Walk(walk) => walk.next(call)?,
            };
            if let Some(entry) = next {
                if self.seen.insert(entry.display.clone()) {
                    return Ok(Some(entry));
                }
                continue;
            }
            self.pending.pop_front();
        }
    }
}

fn prepare_source(
    call: &ToolCall,
    spec: &str,
    hidden: bool,
    gitignore: bool,
    max_depth: Option<usize>,
) -> Result<DiscoverySource, ToolError> {
    if has_glob(spec) {
        prepare_glob(call, spec, hidden, gitignore, max_depth)
    } else {
        prepare_exact(call, spec, hidden, gitignore, max_depth)
    }
}

fn prepare_exact(
    call: &ToolCall,
    spec: &str,
    hidden: bool,
    gitignore: bool,
    max_depth: Option<usize>,
) -> Result<DiscoverySource, ToolError> {
    let (requested, resolved) = match resolve_existing(call, spec, false) {
        Ok(resolved) => resolved,
        Err(error) if error.code == "file.notFound" => {
            return Ok(DiscoverySource::Single(None));
        }
        Err(error) => return Err(error),
    };
    let metadata = resolved
        .metadata()
        .map_err(|error| ToolError::new("file.notFound", error.to_string()))?;
    if metadata.is_file() || metadata.is_symlink() {
        return Ok(DiscoverySource::Single(Some(DiscoveredEntry {
            display: requested.raw,
            resolved,
            entry_type: kind(&metadata),
        })));
    }
    if !metadata.is_dir() {
        return Ok(DiscoverySource::Single(None));
    }
    Ok(DiscoverySource::Walk(WalkState::new(
        Some(call.workspace.as_path()),
        resolved,
        requested.raw,
        None,
        hidden,
        gitignore,
        max_depth,
    )?))
}

fn prepare_glob(
    call: &ToolCall,
    spec: &str,
    hidden: bool,
    gitignore: bool,
    max_depth: Option<usize>,
) -> Result<DiscoverySource, ToolError> {
    let requested = requested_path(call, spec)?;
    if requested.namespace != crate::instance::sandbox::path::PathNamespace::Absolute {
        authorize(call, requested.namespace, false)?;
    }
    let wildcard = spec
        .find(['*', '?', '['])
        .ok_or_else(|| ToolError::new("file.invalidPattern", "glob has no wildcard"))?;
    let slash = spec[..wildcard]
        .rfind('/')
        .unwrap_or(if spec.starts_with("./") { 1 } else { 0 });
    let root_raw = if slash <= 1 && spec.starts_with("./") {
        "./"
    } else if slash == 0 || cfg!(windows) && slash == 2 && spec.as_bytes().get(1) == Some(&b':') {
        &spec[..slash + 1]
    } else {
        &spec[..slash]
    };
    let pattern = spec[slash + 1..].to_string();
    let (root_requested, root) = match resolve_existing(call, root_raw, false) {
        Ok(resolved) => resolved,
        Err(error) if error.code == "file.notFound" => {
            return Ok(DiscoverySource::Single(None));
        }
        Err(error) => return Err(error),
    };
    let metadata = match root.metadata() {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(DiscoverySource::Single(None));
        }
        Err(error) => return Err(ToolError::new("file.readFailed", error.to_string())),
    };
    if !metadata.is_dir() {
        return Err(ToolError::new(
            "file.notDirectory",
            "glob root is not a directory",
        ));
    }
    let matcher = Arc::new(
        Glob::new(&pattern)
            .map_err(|error| ToolError::new("file.invalidPattern", error.to_string()))?
            .compile_matcher(),
    );
    Ok(DiscoverySource::Walk(WalkState::new(
        Some(call.workspace.as_path()),
        root,
        root_requested.raw,
        Some(matcher),
        hidden,
        gitignore,
        max_depth,
    )?))
}

impl WalkState {
    fn new(
        workspace_boundary: Option<&Path>,
        root: ResolvedPath,
        display_root: String,
        matcher: Option<Arc<GlobMatcher>>,
        hidden: bool,
        gitignore: bool,
        max_depth: Option<usize>,
    ) -> Result<Self, ToolError> {
        let directory = root
            .open_directory()
            .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
        let initial_ignores = if gitignore {
            load_ancestor_ignore_rules(&root.canonical, workspace_boundary)?
        } else {
            Vec::new()
        };
        let frame = build_frame(&directory, PathBuf::new(), initial_ignores, gitignore)?;
        Ok(Self {
            root,
            display_root,
            matcher,
            hidden,
            gitignore,
            max_depth,
            frames: VecDeque::from([frame]),
        })
    }

    fn next(&mut self, call: &ToolCall) -> Result<Option<DiscoveredEntry>, ToolError> {
        loop {
            call.check_cancelled()?;
            let Some(frame) = self.frames.front_mut() else {
                return Ok(None);
            };
            if frame.index >= frame.names.len() {
                self.frames.pop_front();
                continue;
            }
            let name = frame.names[frame.index].clone();
            frame.index += 1;
            let directory = frame.directory.clone();
            let relative_directory = frame.relative_directory.clone();
            let ignore_stack = frame.ignore_stack.clone();

            let name_text = name.to_string_lossy();
            if name_text == ".git" {
                continue;
            }
            if !self.hidden && name_text.starts_with('.') {
                continue;
            }
            let relative = relative_directory.join(&name);
            let metadata = directory
                .metadata(Path::new(&name), false)
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
            if self.gitignore && is_ignored(&ignore_stack, &relative, metadata.is_dir()) {
                continue;
            }
            let relative_text = relative.to_string_lossy().replace('\\', "/");
            let resolved = self.root.join(&relative);
            let display = if self.display_root == "./" {
                format!("./{relative_text}")
            } else {
                format!(
                    "{}/{}",
                    self.display_root.trim_end_matches('/'),
                    relative_text
                )
            };

            if metadata.is_dir()
                && !metadata.is_symlink()
                && self
                    .max_depth
                    .is_none_or(|depth| relative.components().count() < depth)
            {
                let child = directory
                    .open_directory(Path::new(&name))
                    .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
                self.frames.push_back(build_frame(
                    &child,
                    relative.clone(),
                    ignore_stack,
                    self.gitignore,
                )?);
            }

            if self
                .matcher
                .as_ref()
                .is_none_or(|matcher| matcher.is_match(&relative_text))
            {
                return Ok(Some(DiscoveredEntry {
                    display,
                    resolved,
                    entry_type: kind(&metadata),
                }));
            }
        }
    }
}

fn build_frame(
    directory: &ResolvedDirectory,
    relative_directory: PathBuf,
    mut ignore_stack: Vec<ScopedGitignore>,
    gitignore: bool,
) -> Result<WalkFrame, ToolError> {
    if gitignore {
        load_ignore_rules(directory, &relative_directory, &mut ignore_stack)?;
    }
    let mut names = directory
        .entries()
        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
    names.sort_by(|left, right| left.to_string_lossy().cmp(&right.to_string_lossy()));
    Ok(WalkFrame {
        directory: directory.clone(),
        relative_directory,
        names: Arc::new(names),
        index: 0,
        ignore_stack,
    })
}

fn load_ignore_rules(
    directory: &ResolvedDirectory,
    relative_directory: &Path,
    ignore_stack: &mut Vec<ScopedGitignore>,
) -> Result<(), ToolError> {
    for file_name in [".gitignore", ".ignore"] {
        let file = match directory.open_file(Path::new(file_name)) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(ToolError::new("file.readFailed", error.to_string())),
        };
        let source = relative_directory.join(file_name);
        ignore_stack.push(ScopedGitignore {
            matcher: parse_gitignore_file(file, &source)?,
            prefix: PathBuf::new(),
        });
    }
    Ok(())
}

fn parse_gitignore_file(file: File, source: &Path) -> Result<Arc<Gitignore>, ToolError> {
    let mut builder = GitignoreBuilder::new(PathBuf::new());
    for line in BufReader::new(file).lines() {
        builder
            .add_line(
                Some(source.to_path_buf()),
                &line.map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
            )
            .map_err(|error| ToolError::new("file.invalidPattern", error.to_string()))?;
    }
    Ok(Arc::new(builder.build().map_err(|error| {
        ToolError::new("file.invalidPattern", error.to_string())
    })?))
}

fn load_ancestor_ignore_rules(
    root_canonical: &Path,
    workspace_boundary: Option<&Path>,
) -> Result<Vec<ScopedGitignore>, ToolError> {
    // Walk upward from root's parent to find enclosing git repo root (or workspace root if not in a git repo).
    let mut ancestors = Vec::new();
    let mut found_git_root = false;
    let mut current = root_canonical.parent();
    while let Some(dir) = current {
        ancestors.push(dir.to_path_buf());
        if dir.join(".git").exists() {
            found_git_root = true;
            break;
        }
        current = dir.parent();
    }

    if !found_git_root {
        // Without a .git marker, only inherit rules within the workspace boundary to avoid
        // accidentally picking up unrelated ignore files from / or parent home directories.
        let Some(boundary) = workspace_boundary else {
            return Ok(Vec::new());
        };
        let canonical_boundary = std::fs::canonicalize(boundary).unwrap_or_else(|_| boundary.to_path_buf());
        if !root_canonical.starts_with(&canonical_boundary) {
            return Ok(Vec::new());
        }
        ancestors.retain(|dir| dir.starts_with(&canonical_boundary));
    }

    // Apply outermost rules first so closer .gitignore files (and their negations) take precedence.
    ancestors.reverse();
    let mut ignore_stack = Vec::new();
    for ancestor in ancestors {
        let Ok(prefix) = root_canonical.strip_prefix(&ancestor) else {
            continue;
        };
        for file_name in [".gitignore", ".ignore"] {
            let ignore_path = ancestor.join(file_name);
            let file = match File::open(&ignore_path) {
                Ok(file) => file,
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied
                    ) =>
                {
                    continue;
                }
                Err(_) => continue,
            };
            let matcher = parse_gitignore_file(file, Path::new(file_name))?;
            ignore_stack.push(ScopedGitignore {
                matcher,
                prefix: prefix.to_path_buf(),
            });
        }
    }
    Ok(ignore_stack)
}

fn is_ignored(matchers: &[ScopedGitignore], path: &Path, is_dir: bool) -> bool {
    let mut ignored = false;
    for entry in matchers {
        let candidate: Cow<'_, Path> = if entry.prefix.as_os_str().is_empty() {
            Cow::Borrowed(path)
        } else {
            Cow::Owned(entry.prefix.join(path))
        };
        let matched = entry
            .matcher
            .matched_path_or_any_parents(candidate.as_ref(), is_dir);
        if matched.is_ignore() {
            ignored = true;
        } else if matched.is_whitelist() {
            ignored = false;
        }
    }
    ignored
}

fn kind(metadata: &ResolvedMetadata) -> &'static str {
    if metadata.is_symlink() {
        "symlink"
    } else if metadata.is_dir() {
        "directory"
    } else if metadata.is_file() {
        "file"
    } else {
        "other"
    }
}

fn has_glob(value: &str) -> bool {
    value.contains(['*', '?', '['])
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn ancestor_gitignore_applies_to_subdirectory_searches() {
        let dir = tempdir().unwrap();
        let repo = dir.path();
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(repo.join("packages/shared/dist")).unwrap();
        std::fs::create_dir_all(repo.join("packages/shared/src")).unwrap();
        std::fs::write(
            repo.join(".gitignore"),
            "dist/\n/root-only/\n/packages/shared/generated/\n*.log\n",
        )
        .unwrap();
        std::fs::write(repo.join("packages/shared/.gitignore"), "!important.log\n").unwrap();

        let subroot = std::fs::canonicalize(repo.join("packages/shared")).unwrap();
        let mut stack = load_ancestor_ignore_rules(&subroot, None).unwrap();
        let sub_file = File::open(subroot.join(".gitignore")).unwrap();
        stack.push(ScopedGitignore {
            matcher: parse_gitignore_file(sub_file, Path::new(".gitignore")).unwrap(),
            prefix: PathBuf::new(),
        });

        // Unanchored rule from repo root ignores dist/ inside subdirectory.
        assert!(is_ignored(&stack, Path::new("dist"), true));
        assert!(is_ignored(&stack, Path::new("dist/index.js"), false));
        // Anchored rule /root-only/ does NOT ignore packages/shared/root-only/.
        assert!(!is_ignored(&stack, Path::new("root-only"), true));
        // Anchored rule /packages/shared/generated/ DOES ignore generated/ inside packages/shared.
        assert!(is_ignored(&stack, Path::new("generated"), true));
        assert!(is_ignored(&stack, Path::new("generated/out.ts"), false));
        // Negation in closer .gitignore overrides repo-root *.log.
        assert!(is_ignored(&stack, Path::new("debug.log"), false));
        assert!(!is_ignored(&stack, Path::new("important.log"), false));
        // Normal source files are not ignored.
        assert!(!is_ignored(&stack, Path::new("src/index.ts"), false));
    }
}
