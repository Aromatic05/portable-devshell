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

use devshell_worker_core::instance::sandbox::path::{
    PathNamespace, ResolvedDirectory, ResolvedMetadata, ResolvedPath, normalize_requested_path,
};
use crate::file::{authorize, requested_path, resolve_existing};
use crate::{ToolCall, ToolError};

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

    pub fn unreached_specs(&self, include_front: bool) -> impl ExactSizeIterator<Item = &str> {
        self.pending
            .iter()
            .skip(usize::from(!include_front))
            .map(|entry| entry.spec.as_str())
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
        call,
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
    if requested.namespace != devshell_worker_core::instance::sandbox::path::PathNamespace::Absolute {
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
        call,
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
        call: &ToolCall,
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
            load_ancestor_ignore_rules(call, &root.canonical, &directory)?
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
    call: &ToolCall,
    root_canonical: &Path,
    root_directory: &ResolvedDirectory,
) -> Result<Vec<ScopedGitignore>, ToolError> {
    let is_git_root = |directory: &ResolvedDirectory| {
        directory.metadata(Path::new(".git"), false).is_ok_and(|metadata| {
            metadata.is_dir() || metadata.is_file()
        })
    };
    // The walk loads the search root's own ignore files separately.
    if is_git_root(root_directory) {
        return Ok(Vec::new());
    }
    let workspace = if !call.stateless && authorize(call, PathNamespace::Workspace, false).is_ok() {
        let (_, resolved) = resolve_existing(call, "./", false)?;
        root_canonical.starts_with(&resolved.canonical).then_some(resolved)
    } else {
        None
    };
    let workspace_directory = workspace.as_ref().map(ResolvedPath::open_directory).transpose()
        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
    let allow_absolute = authorize(call, PathNamespace::Absolute, false).is_ok();
    let mut ancestors = Vec::new();
    let mut found_git_root = false;
    for path in root_canonical.ancestors().skip(1) {
        call.check_cancelled()?;
        let relative = workspace.as_ref().and_then(|root| path.strip_prefix(&root.canonical).ok());
        let directory = match (workspace_directory.as_ref(), relative) {
            (Some(directory), Some(relative)) => directory.open_directory(relative),
            _ if allow_absolute => ResolvedDirectory::open_authorized_absolute(path),
            _ => break,
        };
        let Ok(directory) = directory else { continue };
        found_git_root = is_git_root(&directory);
        ancestors.push((path, directory, relative.is_some()));
        if found_git_root {
            break;
        }
    }

    if !found_git_root {
        // Do not apply unrelated ignore files outside a workspace or repository.
        ancestors.retain(|(_, _, inside_workspace)| *inside_workspace);
    }

    // Apply outermost rules first so closer .gitignore files (and their negations) take precedence.
    let mut ignore_stack = Vec::new();
    for (ancestor, directory, _) in ancestors.into_iter().rev() {
        let Ok(prefix) = root_canonical.strip_prefix(&ancestor) else {
            continue;
        };
        for file_name in [".gitignore", ".ignore"] {
            let file_name = Path::new(file_name);
            if !directory.metadata(file_name, false).is_ok_and(|metadata| metadata.is_file()) {
                continue;
            }
            let Ok(file) = directory.open_file(file_name) else { continue };
            let matcher = parse_gitignore_file(file, file_name)?;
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
    use devshell_worker_core::instance::sandbox::{SecurityMode, build_security_policy};
    use crate::{ToolCancellation, ToolProgressEmitter};
    use tempfile::tempdir;

    fn search_call(workspace: &Path, mode: SecurityMode) -> ToolCall {
        ToolCall {
            workspace: workspace.to_path_buf(),
            stateless: false,
            params: serde_json::Value::Null,
            ctx_id: "search-tests".to_string(),
            operation_id: "search-tests".to_string(),
            wait_handoff: false,
            grep_page_bytes: None,
            task_creation_id: None,
            source: None,
            policy: build_security_policy(mode),
            cancellation: ToolCancellation::default(),
            progress: ToolProgressEmitter::new(|_| {}),
        }
    }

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

        let call = search_call(repo, SecurityMode::Workspace);
        let (_, root) = resolve_existing(&call, "./packages/shared", false).unwrap();
        let directory = root.open_directory().unwrap();
        let stack = load_ancestor_ignore_rules(&call, &root.canonical, &directory).unwrap();
        let frame = build_frame(&directory, PathBuf::new(), stack, true).unwrap();
        let stack = frame.ignore_stack;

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

    #[test]
    fn workspace_search_uses_only_the_workspace_ignore_scope() {
        let repo = tempdir().unwrap();
        let workspace = repo.path().join("workspace");
        std::fs::create_dir(repo.path().join(".git")).unwrap();
        std::fs::create_dir_all(workspace.join("src")).unwrap();
        std::fs::write(repo.path().join(".gitignore"), "*.txt\n").unwrap();
        std::fs::write(workspace.join(".gitignore"), "*.log\n").unwrap();
        std::fs::write(workspace.join("src/notes.txt"), "notes").unwrap();
        std::fs::write(workspace.join("src/debug.log"), "logs").unwrap();

        let call = search_call(&workspace, SecurityMode::Workspace);
        let mut discovery = DiscoveryCursor::new(&call, &["./src/*".into()], true, true).unwrap();
        assert_eq!(discovery.next(&call).unwrap().unwrap().display, "./src/notes.txt");
        assert!(discovery.next(&call).unwrap().is_none());
    }
}
