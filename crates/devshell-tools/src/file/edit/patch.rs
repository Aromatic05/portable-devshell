pub mod diff;
pub mod stream;
use crate::ToolError;
use std::collections::BTreeSet;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Boundary {
    Anywhere,
    Beginning,
    End,
}

#[derive(Clone, Debug)]
pub(super) struct Hunk {
    pub(super) boundary: Boundary,
    pub(super) anchor: Option<String>,
    pub(super) old_lines: Vec<String>,
    pub(super) new_lines: Vec<String>,
}

#[derive(Clone, Debug)]
pub(super) struct Patch(pub(super) Vec<Hunk>);

#[derive(Debug)]
pub struct PatchApplication {
    pub normalized: String,
    pub unanchored_required_lines: BTreeSet<usize>,
    pub resulting_known_lines: BTreeSet<usize>,
    pub added_lines: usize,
    pub removed_lines: usize,
    line_edits: Vec<(usize, usize, usize)>,
}

impl PatchApplication {
    pub fn remap_seen_lines(&self, old: &BTreeSet<usize>) -> BTreeSet<usize> {
        remap_seen_lines(&self.resulting_known_lines, &self.line_edits, old)
    }
}

pub(super) fn apply(base: &str, patch: &Patch) -> Result<PatchApplication, ToolError> {
    let hunks = &patch.0;
    let final_newline = base.ends_with('\n');
    let body = base.strip_suffix('\n').unwrap_or(base);
    let lines = if base.is_empty() {
        Vec::new()
    } else {
        body.split('\n').map(ToOwned::to_owned).collect::<Vec<_>>()
    };

    let mut located = Vec::with_capacity(hunks.len());
    for (index, hunk) in hunks.iter().enumerate() {
        let anchor = locate_anchor(
            hunk,
            lines.iter().enumerate().filter_map(|(position, line)| {
                (hunk.anchor.as_ref() == Some(line)).then_some(position)
            }),
            index,
        )?;
        let candidates = candidate_positions(&lines, hunk, anchor);
        let position = unique_position(&candidates, index, anchor, None)
            .map_err(|error| attach_nearest_hint(error, &lines, hunk, anchor))?;
        located.push((position, hunk));
    }

    located.sort_by_key(|(position, _)| *position);
    validate_located_overlap(
        located
            .iter()
            .map(|(position, hunk)| (*position, hunk.old_lines.len())),
    )?;

    let mut line_edits = Vec::new();
    let mut unanchored_required_lines = BTreeSet::new();
    let mut added_lines = 0usize;
    let mut removed_lines = 0usize;
    for (position, hunk) in &located {
        let changed = changed_span(hunk);
        if hunk.old_lines.is_empty() && !lines.is_empty() {
            let boundary_line = match hunk.boundary {
                Boundary::Beginning => 1,
                Boundary::End => lines.len(),
                Boundary::Anywhere => unreachable!(),
            };
            unanchored_required_lines.insert(boundary_line);
        }
        line_edits.push((*position, hunk.old_lines.len(), hunk.new_lines.len()));
        added_lines += changed.1;
        removed_lines += changed.0;
    }

    let resulting_known_lines = generated_coverage(&line_edits);
    let mut result = lines;
    for (position, hunk) in located.into_iter().rev() {
        let end = position + hunk.old_lines.len();
        result.splice(position..end, hunk.new_lines.clone());
    }

    let mut normalized = result.join("\n");
    if !result.is_empty() && final_newline {
        normalized.push('\n');
    }
    Ok(PatchApplication {
        normalized,
        unanchored_required_lines,
        resulting_known_lines,
        added_lines,
        removed_lines,
        line_edits,
    })
}

pub(super) fn validate_located_overlap(
    edits: impl IntoIterator<Item = (usize, usize)>,
) -> Result<(), ToolError> {
    let mut ordered = edits.into_iter().collect::<Vec<_>>();
    ordered.sort_unstable();
    for pair in ordered.windows(2) {
        let (left_start, left_len) = pair[0];
        let (right_start, right_len) = pair[1];
        if (left_start == right_start && (left_len > 0 || right_len > 0))
            || left_start + left_len > right_start
        {
            return Err(ToolError::new(
                "file.patchOverlap",
                "patch hunks overlap in the original snapshot",
            ));
        }
    }
    Ok(())
}

// Edits are sorted by original position. Only actual replacement lines are known;
// the next untouched line after a deletion is not newly observed.
pub(super) fn generated_coverage(line_edits: &[(usize, usize, usize)]) -> BTreeSet<usize> {
    let mut result = BTreeSet::new();
    let mut delta = 0isize;
    for &(position, old_len, new_len) in line_edits {
        let start = (position as isize + delta) as usize;
        result.extend(start + 1..start + new_len + 1);
        delta += new_len as isize - old_len as isize;
    }
    result
}

pub(super) fn remap_seen_lines(
    resulting_known_lines: &BTreeSet<usize>,
    line_edits: &[(usize, usize, usize)],
    old: &BTreeSet<usize>,
) -> BTreeSet<usize> {
    let mut result = resulting_known_lines.clone();
    for line in old {
        let zero_based = line.saturating_sub(1);
        let mut delta = 0isize;
        let mut replaced = false;
        for (position, old_len, new_len) in line_edits {
            if zero_based < *position {
                break;
            }
            if zero_based < position + old_len {
                replaced = true;
                break;
            }
            delta += *new_len as isize - *old_len as isize;
        }
        if !replaced {
            let mapped = (zero_based as isize + delta + 1).max(1) as usize;
            result.insert(mapped);
        }
    }
    result
}

pub(super) fn parse(lines: &[&str], legacy: bool) -> Result<Patch, ToolError> {
    let lines = if legacy && lines.last() == Some(&"") {
        &lines[..lines.len() - 1]
    } else {
        lines
    };
    let mut hunks = Vec::new();
    let mut index = 0usize;
    while index < lines.len() {
        let (mut boundary, anchor) = match lines[index] {
            "@@" => {
                index += 1;
                (Boundary::Anywhere, None)
            }
            "@@ BOF" if legacy => {
                index += 1;
                (Boundary::Beginning, None)
            }
            "@@ EOF" if legacy => {
                index += 1;
                (Boundary::End, None)
            }
            value if !legacy && value.starts_with("@@ ") => {
                index += 1;
                (Boundary::Anywhere, Some(value[3..].to_string()))
            }
            value if value.starts_with("@@") => {
                return Err(invalid(format!("unsupported hunk header {value:?}")));
            }
            _ if !legacy && hunks.is_empty() => (Boundary::Anywhere, None),
            _ => return Err(invalid("each patch hunk must start with @@")),
        };
        let mut old_lines = Vec::new();
        let mut new_lines = Vec::new();
        while index < lines.len() && !lines[index].starts_with("@@") {
            let line = lines[index];
            if !legacy && matches!(line, "*** Beginning of File" | "*** End of File") {
                boundary = if line == "*** Beginning of File" {
                    Boundary::Beginning
                } else {
                    Boundary::End
                };
                index += 1;
                while index < lines.len() && lines[index].is_empty() {
                    index += 1;
                }
                break;
            }
            if !legacy && line.is_empty() {
                old_lines.push(String::new());
                new_lines.push(String::new());
                index += 1;
                continue;
            }
            let Some(marker) = line.chars().next() else {
                return Err(invalid("patch lines require a prefix"));
            };
            let value = line[marker.len_utf8()..].to_string();
            match marker {
                ' ' => {
                    old_lines.push(value.clone());
                    new_lines.push(value);
                }
                '-' => old_lines.push(value),
                '+' => new_lines.push(value),
                _ => return Err(invalid("patch lines must start with space, -, or +")),
            }
            index += 1;
        }
        if old_lines.is_empty() && new_lines.is_empty() {
            return Err(invalid("patch hunk cannot be empty"));
        }
        if boundary == Boundary::Anywhere && old_lines.is_empty() {
            if legacy {
                return Err(invalid("an unanchored insertion must use @@ BOF or @@ EOF"));
            }
            boundary = Boundary::End;
        }
        hunks.push(Hunk {
            boundary,
            anchor,
            old_lines,
            new_lines,
        });
    }
    if hunks.is_empty() {
        return Err(ToolError::new(
            "file.emptyOperation",
            "Update File contains no hunks",
        ));
    }
    Ok(Patch(hunks))
}

// Anchors narrow the search without weakening the exact, unique match contract.
// The anchor is itself part of the observed source coverage.
pub(super) fn locate_anchor(
    hunk: &Hunk,
    positions: impl IntoIterator<Item = usize>,
    index: usize,
) -> Result<Option<usize>, ToolError> {
    if hunk.anchor.is_none() {
        return Ok(None);
    }
    let mut positions = positions.into_iter();
    match (positions.next(), positions.next()) {
        (Some(position), None) => Ok(Some(position)),
        (None, _) => Err(ToolError::new(
            "file.patchNotFound",
            "patch anchor did not match any full line in the file snapshot; use an exact line before the hunk or bare @@",
        )
        .with_details(serde_json::json!({"hunk": index + 1, "candidateLines": []}))),
        (Some(first), Some(second)) => Err(ToolError::new(
            "file.patchAmbiguous",
            "patch anchor matched more than once",
        )
        .with_details(
            serde_json::json!({"hunk": index + 1, "candidateLines": [first + 1, second + 1]}),
        )),
    }
}

pub(super) fn unique_position(
    positions: &[usize],
    index: usize,
    anchor: Option<usize>,
    limit: Option<usize>,
) -> Result<usize, ToolError> {
    match positions {
        [position] => Ok(*position),
        [] => match anchor {
            Some(anchor) => {
                let anchor_line = anchor + 1;
                Err(ToolError::new(
                    "file.patchNotFound",
                    format!(
                        "patch context did not match after anchor line {anchor_line}; hunk context must appear strictly after the @@ anchor line (do not repeat or edit the anchor line itself, or use bare @@)"
                    ),
                )
                .with_details(serde_json::json!({
                    "hunk": index + 1,
                    "anchorLine": anchor_line,
                    "candidateLines": [],
                })))
            }
            None => Err(ToolError::new(
                "file.patchNotFound",
                "patch context did not match the file snapshot",
            )
            .with_details(serde_json::json!({"hunk": index + 1, "candidateLines": []}))),
        },
        positions => {
            let mut details = serde_json::json!({
                "hunk": index + 1,
                "candidateLines": positions.iter().take(limit.unwrap_or(usize::MAX)).map(|position| position + 1).collect::<Vec<_>>(),
            });
            if let Some(limit) = limit {
                details["candidateLinesTruncated"] = serde_json::json!(positions.len() > limit);
            }
            Err(ToolError::new(
                "file.patchAmbiguous",
                "patch context matched more than once",
            )
            .with_details(details))
        }
    }
}

pub(super) fn position_matches(position: usize, boundary: Boundary, anchor: Option<usize>) -> bool {
    (boundary != Boundary::Beginning || position == 0)
        && anchor.is_none_or(|anchor| position > anchor)
}

const MAX_NEAREST_SNIPPET_BYTES: usize = 512;

fn attach_nearest_hint(
    mut error: ToolError,
    lines: &[String],
    hunk: &Hunk,
    anchor: Option<usize>,
) -> ToolError {
    if error.code != "file.patchNotFound" || lines.is_empty() || hunk.old_lines.is_empty() {
        return error;
    }
    let start_offset = anchor.map_or(0, |pos| pos.saturating_add(1));
    if start_offset >= lines.len() {
        return error;
    }

    let needles: Vec<(usize, &str)> = hunk
        .old_lines
        .iter()
        .enumerate()
        .map(|(offset, line)| (offset, line.trim()))
        .filter(|(_, trimmed)| !trimmed.is_empty())
        .collect();
    if needles.is_empty() {
        return error;
    }

    let mut best: Option<(usize, usize)> = None; // (score, start_line_index)
    for pos in start_offset..lines.len() {
        let candidate_trimmed = lines[pos].trim();
        if candidate_trimmed.is_empty() {
            continue;
        }
        let mut matched_offset = None;
        for &(offset, needle) in &needles {
            if candidate_trimmed == needle
                || (needle.len() >= 8
                    && candidate_trimmed.len() >= 8
                    && (candidate_trimmed.contains(needle) || needle.contains(candidate_trimmed)))
            {
                matched_offset = Some(offset);
                break;
            }
        }
        let Some(offset) = matched_offset else {
            continue;
        };
        let window_start = pos.saturating_sub(offset).max(start_offset);
        let score = hunk
            .old_lines
            .iter()
            .enumerate()
            .filter(|(idx, expected)| {
                let target_idx = window_start + idx;
                let exp = expected.trim();
                !exp.is_empty()
                    && lines
                        .get(target_idx)
                        .is_some_and(|actual| actual.trim() == exp)
            })
            .count();
        if best.is_none_or(|(best_score, _)| score > best_score) {
            best = Some((score.max(1), window_start));
        }
    }

    let Some((_, best_pos)) = best else {
        return error;
    };
    let snippet_start = best_pos.saturating_sub(2).max(start_offset);
    let snippet_end = (best_pos + hunk.old_lines.len().clamp(1, 6) + 2).min(lines.len());
    let mut snippet = String::new();
    for (idx, line) in lines[snippet_start..snippet_end].iter().enumerate() {
        let rendered = format!("{}: {}\n", snippet_start + idx + 1, line);
        if snippet.len() + rendered.len() > MAX_NEAREST_SNIPPET_BYTES {
            break;
        }
        snippet.push_str(&rendered);
    }
    if !snippet.is_empty()
        && let Some(details) = error
            .details
            .as_mut()
            .and_then(|value| value.as_object_mut())
    {
        details.insert("nearestLine".to_string(), serde_json::json!(best_pos + 1));
        details.insert(
            "actualSnippet".to_string(),
            serde_json::json!(snippet.trim_end_matches('\n')),
        );
    }
    error
}

fn candidate_positions(lines: &[String], hunk: &Hunk, anchor: Option<usize>) -> Vec<usize> {
    if hunk.old_lines.is_empty() {
        let position = match hunk.boundary {
            Boundary::Beginning => 0,
            Boundary::End => lines.len(),
            Boundary::Anywhere => unreachable!(),
        };
        return if position_matches(position, hunk.boundary, anchor) {
            vec![position]
        } else {
            vec![]
        };
    }
    if hunk.old_lines.len() > lines.len() {
        return Vec::new();
    }
    (0..=lines.len() - hunk.old_lines.len())
        .filter(|position| {
            position_matches(*position, hunk.boundary, anchor)
                && (hunk.boundary != Boundary::End
                    || *position + hunk.old_lines.len() == lines.len())
                && lines[*position..*position + hunk.old_lines.len()] == hunk.old_lines
        })
        .collect()
}

pub(super) fn changed_span(hunk: &Hunk) -> (usize, usize) {
    let common_prefix = hunk
        .old_lines
        .iter()
        .zip(&hunk.new_lines)
        .take_while(|(left, right)| left == right)
        .count();
    let common_suffix = hunk
        .old_lines
        .iter()
        .rev()
        .zip(hunk.new_lines.iter().rev())
        .take_while(|(left, right)| left == right)
        .count()
        .min(hunk.old_lines.len().saturating_sub(common_prefix))
        .min(hunk.new_lines.len().saturating_sub(common_prefix));
    (
        hunk.old_lines
            .len()
            .saturating_sub(common_prefix + common_suffix),
        hunk.new_lines
            .len()
            .saturating_sub(common_prefix + common_suffix),
    )
}

fn invalid(message: impl Into<String>) -> ToolError {
    ToolError::new("file.invalidPatch", message.into())
}

#[cfg(test)]
mod tests;
