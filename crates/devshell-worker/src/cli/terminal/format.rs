use super::ProcessDescriptor;

pub(super) fn format_table(resources: &[ProcessDescriptor], show_all: bool) -> String {
    let mut active = Vec::new();
    let mut completed = Vec::new();
    for resource in resources {
        if resource.is_running() || resource.persistent {
            active.push(resource);
        } else {
            completed.push(resource);
        }
    }
    active.sort_by(|left, right| {
        right
            .is_running()
            .cmp(&left.is_running())
            .then_with(|| right.persistent.cmp(&left.persistent))
            .then_with(|| right.created_at_ms.cmp(&left.created_at_ms))
    });
    completed.sort_by(|left, right| right.created_at_ms.cmp(&left.created_at_ms));

    let hidden_completed = if show_all { 0 } else { completed.len() };
    let mut visible = active;
    if show_all {
        visible.extend(completed);
    }

    if visible.is_empty() {
        if hidden_completed > 0 {
            return format!(
                "No active terminals or tasks ({hidden_completed} completed hidden; pass --all to show all)."
            );
        }
        return "No terminals or tasks found.".into();
    }

    let headers = [
        "INSTANCE",
        "ID",
        "NAME",
        "KIND",
        "STATE",
        "CTRL",
        "WORKSPACE",
        "COMMAND",
    ];
    let rows: Vec<[String; 8]> = visible
        .iter()
        .map(|entry| {
            let instance = entry.instance.as_deref().unwrap_or("-").to_string();
            let id = short_id(&entry.id);
            let name = entry.name.as_deref().unwrap_or("-").to_string();
            let kind = if entry.persistent {
                "terminal"
            } else if entry.is_tty() {
                "pty"
            } else {
                "pipe"
            }
            .to_string();
            let state = match entry.state_str() {
                "exited" => match entry.exit.as_ref().and_then(|exit| exit.exit_code) {
                    Some(code) => format!("exited({code})"),
                    None => "exited".into(),
                },
                other => other.to_string(),
            };
            let ctrl = if entry.human_control {
                "human"
            } else if entry.is_tty() {
                "model"
            } else {
                "-"
            }
            .to_string();
            let workspace = entry
                .workspace
                .as_deref()
                .map(|path| truncate_middle(path, 32))
                .unwrap_or_else(|| "(stateless)".into());
            let command = entry
                .command
                .as_deref()
                .map(|cmd| truncate_end(cmd, 36))
                .unwrap_or_else(|| "-".into());
            [instance, id, name, kind, state, ctrl, workspace, command]
        })
        .collect();

    let mut widths = [0usize; 8];
    for (idx, header) in headers.iter().enumerate() {
        widths[idx] = header.len();
    }
    for row in &rows {
        for (idx, cell) in row.iter().enumerate() {
            widths[idx] = widths[idx].max(cell.chars().count());
        }
    }

    let format_row = |cells: &[&str; 8]| -> String {
        let mut line = String::new();
        for (idx, cell) in cells.iter().enumerate() {
            if idx > 0 {
                line.push_str("  ");
            }
            line.push_str(cell);
            if idx < 7 {
                let pad = widths[idx].saturating_sub(cell.chars().count());
                for _ in 0..pad {
                    line.push(' ');
                }
            }
        }
        line
    };

    let mut lines = Vec::with_capacity(rows.len() + 2);
    lines.push(format_row(&headers));
    for row in &rows {
        let refs: [&str; 8] = [
            &row[0], &row[1], &row[2], &row[3], &row[4], &row[5], &row[6], &row[7],
        ];
        lines.push(format_row(&refs));
    }
    if hidden_completed > 0 {
        lines.push(format!(
            "({hidden_completed} completed hidden; pass --all to show all)"
        ));
    }
    lines.join("\n")
}

pub(super) fn display_label(descriptor: &ProcessDescriptor) -> String {
    match descriptor.name.as_deref() {
        Some(name) if !name.is_empty() => format!("{name} ({})", short_id(&descriptor.id)),
        _ => short_id(&descriptor.id),
    }
}

pub(super) fn short_id(id: &str) -> String {
    let rest = id.strip_prefix("process-").unwrap_or(id);
    rest.chars().take(8).collect()
}

fn truncate_end(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let keep = max_chars.saturating_sub(1);
    let prefix: String = text.chars().take(keep).collect();
    format!("{prefix}…")
}

fn truncate_middle(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    let tail_len = max_chars.saturating_sub(2);
    let tail: String = text.chars().skip(count - tail_len).collect();
    format!("…{tail}")
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn format_table_hides_completed_by_default_and_shows_with_all() {
        let resources: Vec<ProcessDescriptor> = serde_json::from_value(json!([
            {
                "instance": "demo-local",
                "id": "process-11111111-2222-3333-4444-555555555555",
                "name": "dev",
                "persistent": true,
                "tty": true,
                "state": "running",
                "humanControl": false,
                "workspace": "/home/user/project",
                "command": "/bin/zsh",
                "createdAtMs": 200
            },
            {
                "instance": "demo-local",
                "id": "process-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
                "persistent": false,
                "tty": false,
                "state": "exited",
                "exit": { "exitCode": 0 },
                "humanControl": false,
                "workspace": "/home/user/project",
                "command": "echo hi",
                "createdAtMs": 100
            }
        ]))
        .unwrap();
        let active_only = format_table(&resources, false);
        assert!(active_only.contains("11111111"));
        assert!(active_only.contains("dev"));
        assert!(!active_only.contains("aaaaaaaa"));
        assert!(active_only.contains("1 completed hidden"));

        let all = format_table(&resources, true);
        assert!(all.contains("11111111"));
        assert!(all.contains("aaaaaaaa"));
        assert!(all.contains("exited(0)"));
    }
}
