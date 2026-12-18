use std::collections::BTreeSet;

use diffy::{DiffOptions, create_patch, merge};

use super::remap_seen_lines;

use crate::ToolError;

pub fn render(before: &str, after: &str) -> String {
    create_patch(before, after).to_string()
}

pub fn merge_changes(original: &str, current: &str, expected: &str) -> Result<String, ToolError> {
    merge(original, current, expected).map_err(|_| {
        ToolError::retryable(
            "file.revisionMismatch",
            "snapshot changes conflict with the current file",
        )
    })
}

/// After merging an external revision, generated lines are still known only
/// where they survive the merge unchanged. New external content is not coverage.
pub(in crate::file::edit) fn rebase_generated_coverage(
    expected: &str,
    merged: &str,
    known: &BTreeSet<usize>,
) -> BTreeSet<usize> {
    let patch = DiffOptions::new()
        .set_context_len(0)
        .create_patch(expected, merged);
    let edits = patch
        .hunks()
        .iter()
        .map(|hunk| {
            let old = hunk.old_range();
            let position = if old.is_empty() {
                old.start()
            } else {
                old.start() - 1
            };
            (position, old.len(), hunk.new_range().len())
        })
        .collect::<Vec<_>>();
    remap_seen_lines(&BTreeSet::new(), &edits, known)
}

#[cfg(test)]
#[path = "diff_tests.rs"]
mod tests;
