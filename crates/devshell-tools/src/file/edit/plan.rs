use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use crate::ToolCall;
use crate::ToolError;
use crate::file::edit::grammar::ParsedOperation;
use crate::file::edit::patch as context_patch;
use crate::file::edit::patch::diff;
use crate::file::edit::patch::stream as context_patch_stream;
use crate::file::state::{
    ContextFileSnapshot, FULL_SNAPSHOT_LIMIT, SnapshotContent, TextFile, TextFormat,
    TextInspection, TextMetadata,
};
use crate::file::{FileToolState, resolve_create, resolve_create_plan};
use devshell_worker_core::instance::sandbox::path::ResolvedPath;

#[derive(Clone)]
pub(super) enum PreparedOperation {
    Write {
        display: String,
        path: PathBuf,
        content: String,
    },
    Patch {
        display: String,
        path: PathBuf,
        patch: context_patch::Patch,
        base: Option<ContextFileSnapshot>,
    },
    Rewrite {
        display: String,
        path: PathBuf,
        content: String,
        base: Option<ContextFileSnapshot>,
    },
    Delete {
        display: String,
        path: PathBuf,
        base: Option<ContextFileSnapshot>,
    },
    Move {
        source_display: String,
        source: PathBuf,
        target_display: String,
        target: PathBuf,
        base: Option<ContextFileSnapshot>,
    },
}

pub(super) struct AppliedPatch {
    pub(super) updated: TextFile,
    pub(super) seen: BTreeSet<usize>,
    pub(super) added_lines: usize,
    pub(super) removed_lines: usize,
}

#[derive(Clone)]
enum SemanticFile {
    Full(TextFile),
    Sparse {
        disk_source: Option<(String, PathBuf)>,
        metadata: TextMetadata,
        format: TextFormat,
        dirty: bool,
    },
}

#[derive(Clone, Copy)]
struct VirtualEntry {
    exists: bool,
    known: bool,
}

pub(super) fn preflight(
    state: &FileToolState,
    call: &ToolCall,
    operations: Vec<ParsedOperation>,
) -> Result<Vec<PreparedOperation>, ToolError> {
    let mut virtual_entries = HashMap::<PathBuf, VirtualEntry>::new();
    let mut prepared = Vec::with_capacity(operations.len());

    for operation in operations {
        call.check_cancelled()?;
        match operation {
            ParsedOperation::Write { path, content } => {
                ensure_text(&content)?;
                let (display, resolved) = resolve_for_plan(call, &path)?;
                let entry = virtual_entry(&mut virtual_entries, &resolved);
                if entry.exists {
                    return Err(ToolError::new(
                        "file.alreadyExists",
                        format!("Add File target already exists: {path}"),
                    ));
                }
                virtual_entries.insert(
                    resolved.clone(),
                    VirtualEntry {
                        exists: true,
                        known: true,
                    },
                );
                prepared.push(PreparedOperation::Write {
                    display,
                    path: resolved,
                    content,
                });
            }
            ParsedOperation::Patch { path, patch } => {
                let (display, resolved) = resolve_for_plan(call, &path)?;
                let mut entry = virtual_entry(&mut virtual_entries, &resolved);
                if !entry.exists {
                    return Err(ToolError::new(
                        "file.notFound",
                        format!("Update File target does not exist: {path}"),
                    ));
                }
                let base = if entry.known {
                    None
                } else {
                    match edit_base(state, call, &display, &resolved) {
                        Ok(snapshot) => Some(snapshot),
                        Err(error)
                            if error.code == "file.snapshotRequired"
                                && patch_is_self_anchored(&patch)
                                && within_unread_patch_limit(&resolved) =>
                        {
                            None
                        }
                        Err(error) => return Err(error),
                    }
                };
                entry.known = true;
                virtual_entries.insert(resolved.clone(), entry);
                prepared.push(PreparedOperation::Patch {
                    display,
                    path: resolved,
                    patch,
                    base,
                });
            }
            ParsedOperation::Rewrite { path, content } => {
                ensure_text(&content)?;
                let (display, resolved) = resolve_for_plan(call, &path)?;
                let mut entry = virtual_entry(&mut virtual_entries, &resolved);
                if !entry.exists {
                    return Err(ToolError::new(
                        "file.notFound",
                        format!("Rewrite File target does not exist: {path}"),
                    ));
                }
                let base = if entry.known {
                    None
                } else {
                    Some(edit_base(state, call, &display, &resolved)?)
                };
                entry.known = true;
                virtual_entries.insert(resolved.clone(), entry);
                prepared.push(PreparedOperation::Rewrite {
                    display,
                    path: resolved,
                    content,
                    base,
                });
            }
            ParsedOperation::Delete { path } => {
                let (display, resolved) = resolve_for_plan(call, &path)?;
                let entry = virtual_entry(&mut virtual_entries, &resolved);
                if !entry.exists {
                    return Err(ToolError::new(
                        "file.notFound",
                        format!("Delete File target does not exist: {path}"),
                    ));
                }
                let base = if entry.known {
                    None
                } else {
                    Some(edit_base(state, call, &display, &resolved)?)
                };
                virtual_entries.insert(
                    resolved.clone(),
                    VirtualEntry {
                        exists: false,
                        known: false,
                    },
                );
                prepared.push(PreparedOperation::Delete {
                    display,
                    path: resolved,
                    base,
                });
            }
            ParsedOperation::Move { source, target } => {
                let (source_display, source_path) = resolve_for_plan(call, &source)?;
                let (target_display, target_path) = resolve_for_plan(call, &target)?;
                if source_path == target_path {
                    return Err(ToolError::new(
                        "file.pathConflict",
                        "Move to source and target resolve to the same path",
                    ));
                }
                let source_entry = virtual_entry(&mut virtual_entries, &source_path);
                if !source_entry.exists {
                    return Err(ToolError::new(
                        "file.notFound",
                        format!("Move to source does not exist: {source}"),
                    ));
                }
                let target_entry = virtual_entry(&mut virtual_entries, &target_path);
                if target_entry.exists {
                    return Err(ToolError::new(
                        "file.alreadyExists",
                        format!("Move to target already exists: {target}"),
                    ));
                }
                let base = if source_entry.known {
                    None
                } else {
                    Some(edit_base(state, call, &source_display, &source_path)?)
                };
                virtual_entries.insert(
                    source_path.clone(),
                    VirtualEntry {
                        exists: false,
                        known: false,
                    },
                );
                virtual_entries.insert(
                    target_path.clone(),
                    VirtualEntry {
                        exists: true,
                        known: true,
                    },
                );
                prepared.push(PreparedOperation::Move {
                    source_display,
                    source: source_path,
                    target_display,
                    target: target_path,
                    base,
                });
            }
        }
    }

    Ok(prepared)
}

pub(super) fn validate_semantics(
    call: &ToolCall,
    operations: &[PreparedOperation],
) -> Result<(), (usize, ToolError)> {
    let mut virtual_files = HashMap::<PathBuf, Option<SemanticFile>>::new();
    let mut local_snapshots = HashMap::<PathBuf, ContextFileSnapshot>::new();

    for (offset, operation) in operations.iter().cloned().enumerate() {
        let index = offset + 1;
        let result = (|| -> Result<(), ToolError> {
            call.check_cancelled()?;
            let operation = bind_local_snapshot(operation, &local_snapshots)?;
            match operation {
                PreparedOperation::Write {
                    display,
                    path,
                    content,
                } => {
                    if !virtual_files.contains_key(&path) {
                        require_semantic_absent(call, &display, &path)?;
                    }
                    let text = TextFile::from_normalized_format(
                        TextFormat {
                            bom: false,
                            final_newline: content.ends_with('\n'),
                            line_ending: "\n",
                        },
                        &content,
                    )?;
                    let seen = (1..=text.lines.len()).collect::<BTreeSet<_>>();
                    let snapshot = semantic_snapshot(&path, &text, seen);
                    virtual_files.insert(path.clone(), Some(SemanticFile::Full(text)));
                    local_snapshots.insert(path, snapshot);
                }
                PreparedOperation::Patch {
                    display,
                    path,
                    patch,
                    base,
                } => {
                    if base.is_none()
                        && (!patch_is_self_anchored(&patch) || !within_unread_patch_limit(&path))
                    {
                        return Err(snapshot_required(&path));
                    }
                    if let Some(base) = base.as_ref()
                        && matches!(base.content, SnapshotContent::Sparse)
                        && !matches!(virtual_files.get(&path), Some(Some(SemanticFile::Full(_))))
                    {
                        let (disk_source, already_dirty) = match virtual_files.get(&path) {
                            Some(None) => {
                                return Err(ToolError::new(
                                    "tool.internalError",
                                    format!(
                                        "semantic change-set state marks {} as absent",
                                        path.display()
                                    ),
                                ));
                            }
                            Some(Some(SemanticFile::Sparse {
                                disk_source, dirty, ..
                            })) => (disk_source.clone(), *dirty),
                            Some(Some(SemanticFile::Full(_))) => unreachable!(),
                            None => (Some((display.clone(), path.clone())), false),
                        };
                        if already_dirty {
                            return Err(ToolError::new(
                                "tool.invalidArguments",
                                format!(
                                    "multiple Update File blocks targeting large file {} in one change-set are not supported; combine hunks into a single Update File block",
                                    path.display()
                                ),
                            ));
                        }
                        let (src_display, src_path) = disk_source.ok_or_else(|| {
                            ToolError::new(
                                "tool.internalError",
                                format!("semantic sparse source is missing for {}", path.display()),
                            )
                        })?;
                        let resolved = rebind_for_execution(call, &src_display, &src_path)?;
                        let plan = context_patch_stream::plan_streaming(
                            resolved.open_file().map_err(|error| {
                                ToolError::new("file.readFailed", error.to_string())
                            })?,
                            &patch,
                            &call.cancellation,
                        )?;
                        require_revision_value(base, &plan.inspection.metadata.revision)?;
                        if !plan.unanchored_required_lines.is_empty() {
                            require_coverage(call, base, &plan.unanchored_required_lines)?;
                        }
                        let seen = plan.remap_seen_lines(&base.seen_lines);
                        let mut next_metadata = plan.inspection.metadata.clone();
                        next_metadata.total_lines = next_metadata
                            .total_lines
                            .saturating_add(plan.added_lines)
                            .saturating_sub(plan.removed_lines);
                        let changed = plan.added_lines > 0 || plan.removed_lines > 0;
                        let next_snapshot = ContextFileSnapshot {
                            canonical_path: path.display().to_string(),
                            revision: next_metadata.revision.clone(),
                            seen_lines: seen,
                            total_lines: next_metadata.total_lines,
                            content: SnapshotContent::Sparse,
                            ordinal: 0,
                            last_accessed_at_ms: 0,
                        };
                        virtual_files.insert(
                            path.clone(),
                            Some(SemanticFile::Sparse {
                                disk_source: (!changed).then_some((src_display, src_path)),
                                metadata: next_metadata,
                                format: plan.inspection.format,
                                dirty: changed,
                            }),
                        );
                        local_snapshots.insert(path, next_snapshot);
                    } else {
                        let current = semantic_current(call, &display, &path, &virtual_files)?;
                        let applied =
                            apply_patch_to_snapshot(call, &path, &current, &patch, base.as_ref())?;
                        let snapshot = semantic_snapshot(&path, &applied.updated, applied.seen);
                        virtual_files
                            .insert(path.clone(), Some(SemanticFile::Full(applied.updated)));
                        local_snapshots.insert(path, snapshot);
                    }
                }
                PreparedOperation::Rewrite {
                    display,
                    path,
                    content,
                    base,
                } => {
                    let base = require_bound_base(base)?;
                    let format = if matches!(base.content, SnapshotContent::Sparse)
                        && !matches!(virtual_files.get(&path), Some(Some(SemanticFile::Full(_))))
                    {
                        match virtual_files.get(&path) {
                            Some(None) => {
                                return Err(ToolError::new(
                                    "tool.internalError",
                                    format!(
                                        "semantic change-set state marks {} as absent",
                                        path.display()
                                    ),
                                ));
                            }
                            Some(Some(SemanticFile::Sparse {
                                metadata, format, ..
                            })) => {
                                require_revision_value(&base, &metadata.revision)?;
                                *format
                            }
                            Some(Some(SemanticFile::Full(_))) => unreachable!(),
                            None => {
                                let resolved = rebind_for_execution(call, &display, &path)?;
                                let inspection = TextInspection::inspect_file(
                                    resolved.open_file().map_err(|error| {
                                        ToolError::new("file.readFailed", error.to_string())
                                    })?,
                                    &call.cancellation,
                                )?;
                                require_revision_value(&base, &inspection.metadata.revision)?;
                                inspection.format
                            }
                        }
                    } else {
                        let current = semantic_current(call, &display, &path, &virtual_files)?;
                        require_revision(&base, &current)?;
                        TextFormat {
                            bom: current.bom,
                            final_newline: current.final_newline,
                            line_ending: current.line_ending,
                        }
                    };
                    let updated = TextFile::from_normalized_format(format, &content)?;
                    let seen = (1..=updated.lines.len()).collect::<BTreeSet<_>>();
                    let snapshot = semantic_snapshot(&path, &updated, seen);
                    virtual_files.insert(path.clone(), Some(SemanticFile::Full(updated)));
                    local_snapshots.insert(path, snapshot);
                }
                PreparedOperation::Delete {
                    display,
                    path,
                    base,
                } => {
                    let base = require_bound_base(base)?;
                    if matches!(base.content, SnapshotContent::Sparse)
                        && !matches!(virtual_files.get(&path), Some(Some(SemanticFile::Full(_))))
                    {
                        match virtual_files.get(&path) {
                            Some(None) => {
                                return Err(ToolError::new(
                                    "tool.internalError",
                                    format!(
                                        "semantic change-set state marks {} as absent",
                                        path.display()
                                    ),
                                ));
                            }
                            Some(Some(SemanticFile::Sparse { metadata, .. })) => {
                                require_revision_value(&base, &metadata.revision)?;
                            }
                            Some(Some(SemanticFile::Full(_))) => unreachable!(),
                            None => {
                                let resolved = rebind_for_execution(call, &display, &path)?;
                                let metadata = TextMetadata::inspect_file(
                                    resolved.open_file().map_err(|error| {
                                        ToolError::new("file.readFailed", error.to_string())
                                    })?,
                                    &call.cancellation,
                                )?;
                                require_revision_value(&base, &metadata.revision)?;
                            }
                        }
                    } else {
                        let current = semantic_current(call, &display, &path, &virtual_files)?;
                        require_revision(&base, &current)?;
                    }
                    virtual_files.insert(path.clone(), None);
                    local_snapshots.remove(&path);
                }
                PreparedOperation::Move {
                    source_display,
                    source,
                    target_display,
                    target,
                    base,
                } => {
                    let base = require_bound_base(base)?;
                    let moved = if matches!(base.content, SnapshotContent::Sparse)
                        && !matches!(
                            virtual_files.get(&source),
                            Some(Some(SemanticFile::Full(_)))
                        ) {
                        match virtual_files.get(&source) {
                            Some(None) => {
                                return Err(ToolError::new(
                                    "tool.internalError",
                                    format!(
                                        "semantic change-set state marks {} as absent",
                                        source.display()
                                    ),
                                ));
                            }
                            Some(Some(sparse @ SemanticFile::Sparse { metadata, .. })) => {
                                require_revision_value(&base, &metadata.revision)?;
                                sparse.clone()
                            }
                            Some(Some(SemanticFile::Full(_))) => unreachable!(),
                            None => {
                                let resolved =
                                    rebind_for_execution(call, &source_display, &source)?;
                                let inspection = TextInspection::inspect_file(
                                    resolved.open_file().map_err(|error| {
                                        ToolError::new("file.readFailed", error.to_string())
                                    })?,
                                    &call.cancellation,
                                )?;
                                require_revision_value(&base, &inspection.metadata.revision)?;
                                SemanticFile::Sparse {
                                    disk_source: Some((source_display.clone(), source.clone())),
                                    metadata: inspection.metadata,
                                    format: inspection.format,
                                    dirty: false,
                                }
                            }
                        }
                    } else {
                        let current =
                            semantic_current(call, &source_display, &source, &virtual_files)?;
                        require_revision(&base, &current)?;
                        SemanticFile::Full(current)
                    };
                    if !virtual_files.contains_key(&target) {
                        require_semantic_absent(call, &target_display, &target)?;
                    }
                    let source_snapshot = local_snapshots.get(&source).cloned().unwrap_or(base);
                    let mut target_snapshot = source_snapshot;
                    target_snapshot.canonical_path = target.display().to_string();
                    virtual_files.insert(source.clone(), None);
                    virtual_files.insert(target.clone(), Some(moved));
                    local_snapshots.remove(&source);
                    local_snapshots.insert(target, target_snapshot);
                }
            }
            Ok(())
        })();
        if let Err(error) = result {
            return Err((index, error));
        }
    }

    Ok(())
}

/// Shared patch application logic for both semantic validation and execution.
pub(super) fn apply_patch_to_snapshot(
    call: &ToolCall,
    path: &Path,
    current: &TextFile,
    patch: &context_patch::Patch,
    base: Option<&ContextFileSnapshot>,
) -> Result<AppliedPatch, ToolError> {
    if let Some(base) = base {
        let (original, may_merge) = match &base.content {
            SnapshotContent::Full(content) => (content.clone(), true),
            SnapshotContent::Sparse => {
                require_revision(base, current)?;
                (current.normalized(), false)
            }
        };
        let application = context_patch::apply(&original, patch)?;
        if !application.unanchored_required_lines.is_empty() {
            require_coverage(call, base, &application.unanchored_required_lines)?;
        }
        let (normalized, merged) = if current.revision == base.revision {
            (application.normalized.clone(), false)
        } else if may_merge {
            (
                diff::merge_changes(&original, &current.normalized(), &application.normalized)?,
                true,
            )
        } else {
            return Err(revision_mismatch());
        };
        let updated = TextFile::from_normalized(current, &normalized)?;
        let seen = if merged {
            diff::rebase_generated_coverage(
                &application.normalized,
                &normalized,
                &application.resulting_known_lines,
            )
        } else {
            application.remap_seen_lines(&base.seen_lines)
        };
        return Ok(AppliedPatch {
            updated,
            seen,
            added_lines: application.added_lines,
            removed_lines: application.removed_lines,
        });
    }

    if !patch_is_self_anchored(patch) {
        return Err(snapshot_required(path));
    }
    let application = context_patch::apply(&current.normalized(), patch)?;
    let updated = TextFile::from_normalized(current, &application.normalized)?;
    Ok(AppliedPatch {
        updated,
        seen: application.resulting_known_lines,
        added_lines: application.added_lines,
        removed_lines: application.removed_lines,
    })
}

fn edit_base(
    state: &FileToolState,
    call: &ToolCall,
    display: &str,
    path: &Path,
) -> Result<ContextFileSnapshot, ToolError> {
    if call.stateless {
        let resolved = rebind_for_execution(call, display, path)?;
        let metadata = TextMetadata::inspect_file(
            resolved
                .open_file()
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
            &call.cancellation,
        )?;
        return Ok(ContextFileSnapshot {
            canonical_path: path.display().to_string(),
            revision: metadata.revision,
            seen_lines: BTreeSet::new(),
            total_lines: metadata.total_lines,
            content: SnapshotContent::Sparse,
            ordinal: 0,
            last_accessed_at_ms: 0,
        });
    }
    state
        .context_snapshots
        .lock()
        .unwrap()
        .latest_for_path(&call.ctx_id, path)
}

pub(super) fn bind_local_snapshot(
    operation: PreparedOperation,
    local: &HashMap<PathBuf, ContextFileSnapshot>,
) -> Result<PreparedOperation, ToolError> {
    match operation {
        PreparedOperation::Patch {
            display,
            path,
            patch,
            base,
        } => {
            let resolved = base.or_else(|| local.get(&path).cloned());
            if resolved.is_none() && !patch_is_self_anchored(&patch) {
                return Err(ToolError::new(
                    "tool.internalError",
                    format!("change-set snapshot chain is missing {}", path.display()),
                ));
            }
            Ok(PreparedOperation::Patch {
                display,
                base: resolved,
                path,
                patch,
            })
        }
        PreparedOperation::Rewrite {
            display,
            path,
            content,
            base,
        } => Ok(PreparedOperation::Rewrite {
            display,
            base: Some(resolve_operation_base(base, local, &path)?),
            path,
            content,
        }),
        PreparedOperation::Delete {
            display,
            path,
            base,
        } => Ok(PreparedOperation::Delete {
            display,
            base: Some(resolve_operation_base(base, local, &path)?),
            path,
        }),
        PreparedOperation::Move {
            source_display,
            source,
            target_display,
            target,
            base,
        } => Ok(PreparedOperation::Move {
            source_display,
            base: Some(resolve_operation_base(base, local, &source)?),
            source,
            target_display,
            target,
        }),
        write @ PreparedOperation::Write { .. } => Ok(write),
    }
}

fn resolve_operation_base(
    base: Option<ContextFileSnapshot>,
    local: &HashMap<PathBuf, ContextFileSnapshot>,
    path: &Path,
) -> Result<ContextFileSnapshot, ToolError> {
    base.or_else(|| local.get(path).cloned()).ok_or_else(|| {
        ToolError::new(
            "tool.internalError",
            format!("change-set snapshot chain is missing {}", path.display()),
        )
    })
}

pub(super) fn require_bound_base(
    base: Option<ContextFileSnapshot>,
) -> Result<ContextFileSnapshot, ToolError> {
    base.ok_or_else(|| {
        ToolError::new(
            "tool.internalError",
            "change-set operation reached execution without a bound snapshot",
        )
    })
}

pub(super) fn context_snapshot(
    path: &Path,
    text: &TextFile,
    seen_lines: BTreeSet<usize>,
    ordinal: u64,
) -> ContextFileSnapshot {
    ContextFileSnapshot {
        canonical_path: path.display().to_string(),
        revision: text.revision.clone(),
        seen_lines,
        total_lines: text.lines.len(),
        content: if text.total_bytes <= FULL_SNAPSHOT_LIMIT {
            SnapshotContent::Full(text.normalized())
        } else {
            SnapshotContent::Sparse
        },
        ordinal,
        last_accessed_at_ms: 0,
    }
}

fn resolve_for_plan(call: &ToolCall, raw: &str) -> Result<(String, PathBuf), ToolError> {
    let (requested, canonical) = resolve_create_plan(call, raw)?;
    Ok((requested.raw, canonical))
}

pub(super) fn rebind_for_execution(
    call: &ToolCall,
    raw: &str,
    expected: &Path,
) -> Result<ResolvedPath, ToolError> {
    let (_, resolved) = resolve_create(call, raw)?;
    if resolved.canonical != expected {
        return Err(ToolError::retryable(
            "file.revisionMismatch",
            "path resolved to a different target after preflight",
        ));
    }
    Ok(resolved)
}

fn semantic_current(
    call: &ToolCall,
    display: &str,
    path: &Path,
    virtual_files: &HashMap<PathBuf, Option<SemanticFile>>,
) -> Result<TextFile, ToolError> {
    match virtual_files.get(path) {
        Some(Some(SemanticFile::Full(text))) => return Ok(text.clone()),
        Some(Some(SemanticFile::Sparse { .. })) => {
            return Err(ToolError::new(
                "tool.internalError",
                format!(
                    "semantic change-set attempted full read of sparse file {}",
                    path.display()
                ),
            ));
        }
        Some(None) => {
            return Err(ToolError::new(
                "tool.internalError",
                format!(
                    "semantic change-set state marks {} as absent",
                    path.display()
                ),
            ));
        }
        None => {}
    }
    let resolved = rebind_for_execution(call, display, path)?;
    TextFile::read_file(
        resolved
            .open_file()
            .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
        &call.cancellation,
    )
}

fn require_semantic_absent(call: &ToolCall, display: &str, path: &Path) -> Result<(), ToolError> {
    let (_, rebound) = resolve_create_plan(call, display)?;
    if rebound != path {
        return Err(ToolError::retryable(
            "file.revisionMismatch",
            "path resolved to a different target after preflight",
        ));
    }
    match resolve_create(call, display) {
        Ok((_, resolved)) => {
            if resolved.canonical != path {
                return Err(ToolError::retryable(
                    "file.revisionMismatch",
                    "path resolved to a different target after preflight",
                ));
            }
            let target = resolved
                .target()
                .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
            if target
                .metadata(false)
                .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?
                .is_none()
            {
                return Ok(());
            }
            Err(ToolError::new(
                "file.alreadyExists",
                format!("target already exists: {display}"),
            ))
        }
        Err(error) if error.code == "file.notFound" => Ok(()),
        Err(error) => Err(error),
    }
}

fn semantic_snapshot(
    path: &Path,
    text: &TextFile,
    seen_lines: BTreeSet<usize>,
) -> ContextFileSnapshot {
    ContextFileSnapshot {
        canonical_path: path.display().to_string(),
        revision: text.revision.clone(),
        seen_lines,
        total_lines: text.lines.len(),
        content: SnapshotContent::Full(text.normalized()),
        ordinal: 0,
        last_accessed_at_ms: 0,
    }
}

fn virtual_entry(entries: &mut HashMap<PathBuf, VirtualEntry>, path: &Path) -> VirtualEntry {
    *entries
        .entry(path.to_path_buf())
        .or_insert_with(|| VirtualEntry {
            exists: path.symlink_metadata().is_ok(),
            known: false,
        })
}

fn ensure_text(content: &str) -> Result<(), ToolError> {
    if content.contains('\0') {
        return Err(ToolError::new(
            "file.notText",
            "file content cannot contain NUL bytes",
        ));
    }
    Ok(())
}

pub(super) fn require_revision(
    base: &ContextFileSnapshot,
    current: &TextFile,
) -> Result<(), ToolError> {
    require_revision_value(base, &current.revision)
}

pub(super) fn require_revision_value(
    base: &ContextFileSnapshot,
    revision: &str,
) -> Result<(), ToolError> {
    if revision == base.revision {
        Ok(())
    } else {
        Err(revision_mismatch())
    }
}

pub(super) fn require_coverage(
    call: &ToolCall,
    base: &ContextFileSnapshot,
    required: &BTreeSet<usize>,
) -> Result<(), ToolError> {
    if call.stateless {
        return Ok(());
    }
    let missing = required
        .iter()
        .filter(|line| !base.seen_lines.contains(line))
        .copied()
        .collect::<Vec<_>>();
    if missing.is_empty() {
        return Ok(());
    }
    Err(ToolError::retryable(
        "file.unreadRange",
        "patch modifies or relies on source lines that were not read in this context",
    )
    .with_details(serde_json::json!({
        "missingLines": missing,
    })))
}

pub(super) fn patch_is_self_anchored(patch: &context_patch::Patch) -> bool {
    !patch.0.is_empty() && patch.0.iter().all(|hunk| !hunk.old_lines.is_empty())
}

fn within_unread_patch_limit(path: &Path) -> bool {
    path.metadata()
        .is_ok_and(|metadata| metadata.len() <= FULL_SNAPSHOT_LIMIT as u64)
}

pub(super) fn snapshot_required(path: &Path) -> ToolError {
    ToolError::retryable(
        "file.snapshotRequired",
        "file must be read or searched in this context before editing",
    )
    .with_details(serde_json::json!({ "path": path.display().to_string() }))
}

pub(super) fn revision_mismatch() -> ToolError {
    ToolError::retryable(
        "file.revisionMismatch",
        "file changed after it was read in this context",
    )
}
