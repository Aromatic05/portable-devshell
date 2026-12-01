use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use crate::instance::sandbox::path::ResolvedPath;
use crate::tool::file::edit::output::{
    applied_text_output, base_output, failed_output, limit_detail, not_executed,
};
use crate::tool::file::edit::patch as context_patch;
use crate::tool::file::edit::patch::diff;
use crate::tool::file::edit::patch::stream as context_patch_stream;
use crate::tool::file::edit::plan::{
    PreparedOperation, apply_patch_to_snapshot, bind_local_snapshot, context_snapshot,
    patch_is_self_anchored, rebind_for_execution, require_bound_base, require_coverage,
    require_revision_value, revision_mismatch, snapshot_required,
};
use crate::tool::file::edit::publish::{
    self, PublishMode, atomic_move_no_replace_resolved, publish_text,
};
use crate::tool::file::model::{
    FileChangeAction, FileChangeOperationOutput, FileChangeResultDetail, FileChangeSetOutput,
    FileChangeStatus,
};
use crate::tool::file::state::{
    ContextFileSnapshot, FULL_SNAPSHOT_LIMIT, SnapshotContent, TextFile, TextInspection,
    TextMetadata,
};
use crate::tool::file::{FileToolState, create_parent_directories, resolve_create_plan};
use crate::tool::{ToolCall, ToolError};

pub(super) struct EditExecutor<'a> {
    state: &'a FileToolState,
    call: &'a ToolCall,
    detail: FileChangeResultDetail,
    local_snapshots: HashMap<PathBuf, ContextFileSnapshot>,
}

impl<'a> EditExecutor<'a> {
    pub(super) fn new(
        state: &'a FileToolState,
        call: &'a ToolCall,
        detail: FileChangeResultDetail,
    ) -> Self {
        Self {
            state,
            call,
            detail,
            local_snapshots: HashMap::new(),
        }
    }

    pub(super) fn execute(mut self, operations: Vec<PreparedOperation>) -> FileChangeSetOutput {
        let mut outputs = Vec::with_capacity(operations.len());
        let mut failed = false;

        for operation in operations {
            if failed {
                outputs.push(not_executed(&operation));
                continue;
            }
            if let Err(error) = self.call.check_cancelled() {
                outputs.push(failed_output(&operation, error));
                failed = true;
                continue;
            }
            let bound = match bind_local_snapshot(operation.clone(), &self.local_snapshots) {
                Ok(bound) => bound,
                Err(error) => {
                    outputs.push(failed_output(&operation, error));
                    failed = true;
                    continue;
                }
            };
            match self.execute_one(bound) {
                Ok(output) => outputs.push(output),
                Err(error) => {
                    outputs.push(failed_output(&operation, error));
                    failed = true;
                }
            }
        }

        FileChangeSetOutput {
            operations: outputs,
            omitted_operations: None,
        }
    }

    fn execute_one(
        &mut self,
        operation: PreparedOperation,
    ) -> Result<FileChangeOperationOutput, ToolError> {
        match operation {
            PreparedOperation::Write {
                display,
                path,
                content,
            } => self.execute_write(display, path, content),
            PreparedOperation::Patch {
                display,
                path,
                patch,
                base,
            } => self.execute_patch(display, path, patch, base),
            PreparedOperation::Rewrite {
                display,
                path,
                content,
                base,
            } => self.execute_rewrite(display, path, content, base),
            PreparedOperation::Delete {
                display,
                path,
                base,
            } => self.execute_delete(display, path, base),
            PreparedOperation::Move {
                source_display,
                source,
                target_display,
                target,
                base,
            } => self.execute_move(source_display, source, target_display, target, base),
        }
    }

    fn execute_write(
        &mut self,
        display: String,
        path: PathBuf,
        content: String,
    ) -> Result<FileChangeOperationOutput, ToolError> {
        let (requested, planned) = resolve_create_plan(self.call, &display)?;
        if planned != path {
            return Err(ToolError::retryable(
                "file.revisionMismatch",
                "path resolved to a different target after preflight",
            ));
        }
        create_parent_directories(self.call, &requested)?;
        let resolved = rebind_for_execution(self.call, &display, &path)?;
        let target = resolved
            .target()
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        let lock = self.state.write_lock(&path);
        let _guard = lock.lock().unwrap();
        if target
            .metadata(false)
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?
            .is_some()
        {
            return Err(ToolError::new(
                "file.alreadyExists",
                "Add File target already exists",
            ));
        }
        publish::write_atomic(
            &target,
            content.as_bytes(),
            PublishMode::NoClobber,
            None,
            || Ok(()),
        )?;
        let text = TextFile::read_file(
            target
                .open_file()
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
            &self.call.cancellation,
        )?;
        let snapshot = self.remember_complete(&path, &text);
        self.local_snapshots.insert(path, snapshot);
        Ok(applied_text_output(
            FileChangeAction::Write,
            display,
            "",
            &text.normalized(),
        ))
    }

    fn execute_rewrite(
        &mut self,
        display: String,
        path: PathBuf,
        content: String,
        base: Option<ContextFileSnapshot>,
    ) -> Result<FileChangeOperationOutput, ToolError> {
        let base = require_bound_base(base)?;
        let resolved = rebind_for_execution(self.call, &display, &path)?;
        let lock = self.state.write_lock(&path);
        let _guard = lock.lock().unwrap();
        let inspection = TextInspection::inspect_file(
            resolved
                .open_file()
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
            &self.call.cancellation,
        )?;
        require_revision_value(&base, &inspection.metadata.revision)?;
        let rewritten = TextFile::from_normalized_format(inspection.format, &content)?;
        let sparse_before = if self.detail == FileChangeResultDetail::Diff
            && matches!(base.content, SnapshotContent::Sparse)
        {
            Some(
                TextFile::read_file(
                    resolved
                        .open_file()
                        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
                    &self.call.cancellation,
                )?
                .normalized(),
            )
        } else {
            None
        };
        let unchanged = rewritten.revision == inspection.metadata.revision;
        if !unchanged {
            publish_text(
                &resolved,
                &rewritten,
                Some(&base.revision),
                &self.call.cancellation,
            )?;
        }
        let snapshot = self.remember_complete(&path, &rewritten);
        self.local_snapshots.insert(path, snapshot);
        let before = match &base.content {
            SnapshotContent::Full(content) => Some(content.as_str()),
            SnapshotContent::Sparse => sparse_before.as_deref(),
        };
        if let Some(before) = before {
            return Ok(applied_text_output(
                FileChangeAction::Rewrite,
                display,
                before,
                &rewritten.normalized(),
            ));
        }
        Ok(FileChangeOperationOutput {
            added_lines: (!unchanged && !rewritten.lines.is_empty())
                .then_some(rewritten.lines.len()),
            removed_lines: (!unchanged && inspection.metadata.total_lines > 0)
                .then_some(inspection.metadata.total_lines),
            ..base_output(
                FileChangeAction::Rewrite,
                display,
                None,
                FileChangeStatus::Applied,
            )
        })
    }

    fn execute_patch(
        &mut self,
        display: String,
        path: PathBuf,
        patch: context_patch::Patch,
        base: Option<ContextFileSnapshot>,
    ) -> Result<FileChangeOperationOutput, ToolError> {
        let resolved = rebind_for_execution(self.call, &display, &path)?;
        let lock = self.state.write_lock(&path);
        let _guard = lock.lock().unwrap();
        if let Some(base) = base.as_ref()
            && matches!(base.content, SnapshotContent::Sparse)
            && self.detail == FileChangeResultDetail::Summary
        {
            return self.execute_sparse_patch(
                display,
                path,
                patch,
                base.clone(),
                &resolved,
            );
        }
        if base.is_none()
            && (!patch_is_self_anchored(&patch)
                || resolved
                    .metadata()
                    .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?
                    .len()
                    > FULL_SNAPSHOT_LIMIT as u64)
        {
            return Err(snapshot_required(&path));
        }
        let current = TextFile::read_file(
            resolved
                .open_file()
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
            &self.call.cancellation,
        )?;
        let applied = apply_patch_to_snapshot(self.call, &path, &current, &patch, base.as_ref())?;
        if applied.updated.revision != current.revision {
            publish_text(
                &resolved,
                &applied.updated,
                Some(&current.revision),
                &self.call.cancellation,
            )?;
        }
        let snapshot = self.remember_with_seen(&path, &applied.updated, applied.seen);
        self.local_snapshots.insert(path, snapshot);
        let mut output = applied_text_output(
            FileChangeAction::Patch,
            display,
            &current.normalized(),
            &applied.updated.normalized(),
        );
        output.added_lines = (applied.added_lines > 0).then_some(applied.added_lines);
        output.removed_lines = (applied.removed_lines > 0).then_some(applied.removed_lines);
        Ok(output)
    }

    fn execute_sparse_patch(
        &mut self,
        display: String,
        path: PathBuf,
        patch: context_patch::Patch,
        base: ContextFileSnapshot,
        resolved: &ResolvedPath,
    ) -> Result<FileChangeOperationOutput, ToolError> {
        let plan = context_patch_stream::plan_streaming(
            resolved
                .open_file()
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
            &patch,
            &self.call.cancellation,
        )?;
        require_revision_value(&base, &plan.inspection.metadata.revision)?;
        if !plan.unanchored_required_lines.is_empty() {
            require_coverage(self.call, &base, &plan.unanchored_required_lines)?;
        }
        let seen = plan.remap_seen_lines(&base.seen_lines);
        let updated_metadata = if plan.added_lines == 0 && plan.removed_lines == 0 {
            plan.inspection.metadata.clone()
        } else {
            let target = resolved
                .target()
                .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
            #[cfg(unix)]
            let permissions = Some(
                resolved
                    .metadata()
                    .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?
                    .mode(),
            );
            #[cfg(not(unix))]
            let permissions = None;
            let expected_revision = base.revision.clone();
            let mut written_metadata = None;
            publish::write_atomic_with(
                &target,
                PublishMode::Replace,
                permissions,
                |writer| {
                    written_metadata = Some(plan.write(
                        resolved.open_file().map_err(|error| {
                            ToolError::new("file.readFailed", error.to_string())
                        })?,
                        writer,
                        &self.call.cancellation,
                    )?);
                    Ok(())
                },
                || {
                    let current = TextMetadata::inspect_file(
                        resolved.open_file().map_err(|error| {
                            ToolError::new("file.readFailed", error.to_string())
                        })?,
                        &self.call.cancellation,
                    )?;
                    if current.revision != expected_revision {
                        return Err(ToolError::retryable(
                            "file.revisionMismatch",
                            "file changed while preparing the write",
                        ));
                    }
                    Ok(())
                },
            )?;
            written_metadata.ok_or_else(|| {
                ToolError::new(
                    "tool.internalError",
                    "streaming patch did not produce output metadata",
                )
            })?
        };
        let ordinal = if self.call.stateless {
            0
        } else {
            let ordinal = self.state.next_snapshot_ordinal();
            self.state
                .context_snapshots
                .lock()
                .unwrap()
                .remember_sparse(
                    &self.call.ctx_id,
                    &path,
                    &updated_metadata,
                    seen.iter().copied(),
                    ordinal,
                );
            ordinal
        };
        self.local_snapshots.insert(
            path.clone(),
            ContextFileSnapshot {
                canonical_path: path.display().to_string(),
                revision: updated_metadata.revision.clone(),
                seen_lines: seen,
                total_lines: updated_metadata.total_lines,
                content: SnapshotContent::Sparse,
                ordinal,
                last_accessed_at_ms: 0,
            },
        );
        Ok(FileChangeOperationOutput {
            added_lines: (plan.added_lines > 0).then_some(plan.added_lines),
            removed_lines: (plan.removed_lines > 0).then_some(plan.removed_lines),
            ..base_output(
                FileChangeAction::Patch,
                display,
                None,
                FileChangeStatus::Applied,
            )
        })
    }

    fn execute_delete(
        &mut self,
        display: String,
        path: PathBuf,
        base: Option<ContextFileSnapshot>,
    ) -> Result<FileChangeOperationOutput, ToolError> {
        let base = require_bound_base(base)?;
        let resolved = rebind_for_execution(self.call, &display, &path)?;
        let lock = self.state.write_lock(&path);
        let _guard = lock.lock().unwrap();
        let inspection = TextInspection::inspect_file(
            resolved
                .open_file()
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
            &self.call.cancellation,
        )?;
        require_revision_value(&base, &inspection.metadata.revision)?;
        let before = if self.detail == FileChangeResultDetail::Diff {
            match &base.content {
                SnapshotContent::Full(content) => Some(content.clone()),
                SnapshotContent::Sparse => Some(
                    TextFile::read_file(
                        resolved.open_file().map_err(|error| {
                            ToolError::new("file.readFailed", error.to_string())
                        })?,
                        &self.call.cancellation,
                    )?
                    .normalized(),
                ),
            }
        } else {
            None
        };
        resolved
            .target()
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?
            .remove()
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        if !self.call.stateless {
            self.state
                .context_snapshots
                .lock()
                .unwrap()
                .remove_path(&self.call.ctx_id, &path);
        }
        self.local_snapshots.remove(&path);
        let diff = before
            .as_deref()
            .map(|before| limit_detail(diff::render(before, "")));
        Ok(FileChangeOperationOutput {
            removed_lines: (inspection.metadata.total_lines > 0)
                .then_some(inspection.metadata.total_lines),
            diff: diff.as_ref().map(|diff| diff.0.clone()),
            truncated: diff.as_ref().and_then(|diff| diff.1.then_some(true)),
            ..base_output(
                FileChangeAction::Delete,
                display,
                None,
                FileChangeStatus::Applied,
            )
        })
    }

    fn execute_move(
        &mut self,
        source_display: String,
        source: PathBuf,
        target_display: String,
        target: PathBuf,
        base: Option<ContextFileSnapshot>,
    ) -> Result<FileChangeOperationOutput, ToolError> {
        let base = require_bound_base(base)?;
        let source_resolved = rebind_for_execution(self.call, &source_display, &source)?;
        let (first, second) = if source <= target {
            (
                self.state.write_lock(&source),
                self.state.write_lock(&target),
            )
        } else {
            (
                self.state.write_lock(&target),
                self.state.write_lock(&source),
            )
        };
        let _first_guard = first.lock().unwrap();
        let _second_guard = second.lock().unwrap();
        let current = TextMetadata::inspect_file(
            source_resolved
                .open_file()
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
            &self.call.cancellation,
        )?;
        if current.revision != base.revision {
            return Err(revision_mismatch());
        }
        let (target_requested, planned_target) = resolve_create_plan(self.call, &target_display)?;
        if planned_target != target {
            return Err(ToolError::retryable(
                "file.revisionMismatch",
                "path resolved to a different target after preflight",
            ));
        }
        create_parent_directories(self.call, &target_requested)?;
        let target_resolved = rebind_for_execution(self.call, &target_display, &target)?;
        let source_target = source_resolved
            .target()
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        let target_target = target_resolved
            .target()
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        if target_target
            .metadata(false)
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?
            .is_some()
        {
            return Err(ToolError::new(
                "file.alreadyExists",
                "Move to target already exists",
            ));
        }
        atomic_move_no_replace_resolved(&source_target, &target_target)?;
        if !self.call.stateless {
            self.state
                .context_snapshots
                .lock()
                .unwrap()
                .migrate_path(&self.call.ctx_id, &source, &target);
        }
        let mut moved_snapshot = base;
        moved_snapshot.canonical_path = target.display().to_string();
        self.local_snapshots.remove(&source);
        self.local_snapshots.insert(target, moved_snapshot);
        Ok(base_output(
            FileChangeAction::Move,
            target_display,
            Some(source_display),
            FileChangeStatus::Applied,
        ))
    }

    fn remember_complete(&self, path: &Path, text: &TextFile) -> ContextFileSnapshot {
        self.remember_with_seen(path, text, 1..=text.lines.len())
    }

    fn remember_with_seen(
        &self,
        path: &Path,
        text: &TextFile,
        seen: impl IntoIterator<Item = usize>,
    ) -> ContextFileSnapshot {
        let seen = seen.into_iter().collect::<BTreeSet<_>>();
        if self.call.stateless {
            return context_snapshot(path, text, seen, 0);
        }
        let ordinal = self.state.next_snapshot_ordinal();
        if text.total_bytes <= FULL_SNAPSHOT_LIMIT {
            self.state.context_snapshots.lock().unwrap().remember_full(
                &self.call.ctx_id,
                path,
                text,
                seen.iter().copied(),
                ordinal,
            );
        } else {
            let metadata = TextMetadata {
                revision: text.revision.clone(),
                total_bytes: text.total_bytes,
                total_lines: text.lines.len(),
            };
            self.state
                .context_snapshots
                .lock()
                .unwrap()
                .remember_sparse(
                    &self.call.ctx_id,
                    path,
                    &metadata,
                    seen.iter().copied(),
                    ordinal,
                );
        }
        context_snapshot(path, text, seen, ordinal)
    }
}
