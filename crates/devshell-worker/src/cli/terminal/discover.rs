use std::collections::BTreeSet;

use serde_json::Value;

use crate::capability::process::client::{ProcessHostClient, discover_instance_names};
use crate::daemon::process::daemon_is_responsive;
use crate::instance::InstanceName;
use crate::transport::endpoint::channel::EndpointPaths;

use super::ProcessDescriptor;
use super::format::short_id;

pub(super) struct DiscoveredResource {
    pub(super) client: ProcessHostClient,
    pub(super) descriptor: ProcessDescriptor,
}

pub(super) fn resolve_target_instance(explicit: Option<&str>) -> Result<InstanceName, String> {
    if let Some(raw) = explicit {
        return InstanceName::parse(raw);
    }
    let mut names = BTreeSet::new();
    for client in ProcessHostClient::discover()? {
        names.insert(client.instance().to_string());
    }
    for name in discover_running_daemons()? {
        names.insert(name);
    }
    match names.len() {
        0 => Err(
            "no running instance found on this host; start an instance first or pass --instance <name>"
                .into(),
        ),
        1 => InstanceName::parse(names.iter().next().expect("single instance")),
        _ => Err(format!(
            "multiple running instances found ({}); specify --instance <name>",
            names.into_iter().collect::<Vec<_>>().join(", ")
        )),
    }
}

fn discover_running_daemons() -> Result<Vec<String>, String> {
    let mut running = Vec::new();
    for instance in discover_instance_names()? {
        let Ok(endpoints) = EndpointPaths::resolve(&instance) else {
            continue;
        };
        if daemon_is_responsive(&endpoints) {
            running.push(instance.as_str().to_string());
        }
    }
    running.sort();
    Ok(running)
}

pub(super) fn discover_filtered(
    instance_filter: Option<&str>,
) -> Result<Vec<ProcessHostClient>, String> {
    let clients = ProcessHostClient::discover()?;
    match instance_filter {
        Some(filter) => Ok(clients
            .into_iter()
            .filter(|client| client.instance() == filter)
            .collect()),
        None => Ok(clients),
    }
}

pub(super) fn list_raw(client: &ProcessHostClient) -> Result<Vec<Value>, String> {
    serde_json::from_value(client.list()?).map_err(|error| error.to_string())
}

pub(super) fn list_descriptors(
    client: &ProcessHostClient,
) -> Result<Vec<ProcessDescriptor>, String> {
    let mut descriptors: Vec<ProcessDescriptor> =
        serde_json::from_value(client.list()?).map_err(|error| error.to_string())?;
    for descriptor in &mut descriptors {
        descriptor.instance = Some(client.instance().to_string());
    }
    Ok(descriptors)
}

fn collect_resources(instance_filter: Option<&str>) -> Result<Vec<DiscoveredResource>, String> {
    let mut resources = Vec::new();
    for client in discover_filtered(instance_filter)? {
        for descriptor in list_descriptors(&client)? {
            resources.push(DiscoveredResource {
                client: client.clone(),
                descriptor,
            });
        }
    }
    Ok(resources)
}

pub(super) fn resolve_resource(
    query: &str,
    instance_filter: Option<&str>,
) -> Result<DiscoveredResource, String> {
    let query = query.trim();
    if query.is_empty() {
        return Err("target cannot be empty".into());
    }
    let resources = collect_resources(instance_filter)?;

    // 1. Exact ID match.
    let exact_id: Vec<usize> = resources
        .iter()
        .enumerate()
        .filter(|(_, item)| item.descriptor.id == query)
        .map(|(idx, _)| idx)
        .collect();
    if exact_id.len() == 1 {
        return Ok(resources.into_iter().nth(exact_id[0]).expect("matched"));
    }

    // 2. Exact name match (prefer running/persistent if an older exited task shares a name).
    let exact_name: Vec<usize> = resources
        .iter()
        .enumerate()
        .filter(|(_, item)| item.descriptor.name.as_deref() == Some(query))
        .map(|(idx, _)| idx)
        .collect();
    if let Some(selected) = select_unique_match(&resources, &exact_name, query)? {
        return Ok(resources.into_iter().nth(selected).expect("matched"));
    }

    // 3. Unique ID prefix match (matches either `process-<prefix>` or bare `<uuid-prefix>`).
    let prefix_matches: Vec<usize> = resources
        .iter()
        .enumerate()
        .filter(|(_, item)| {
            let id = item.descriptor.id.as_str();
            !id.is_empty()
                && (id.starts_with(query)
                    || id
                        .strip_prefix("process-")
                        .is_some_and(|uuid| uuid.starts_with(query)))
        })
        .map(|(idx, _)| idx)
        .collect();
    if let Some(selected) = select_unique_match(&resources, &prefix_matches, query)? {
        return Ok(resources.into_iter().nth(selected).expect("matched"));
    }

    Err(format!("unknown process {query}"))
}

fn select_unique_match(
    resources: &[DiscoveredResource],
    indices: &[usize],
    query: &str,
) -> Result<Option<usize>, String> {
    match indices.len() {
        0 => Ok(None),
        1 => Ok(Some(indices[0])),
        _ => {
            let active: Vec<usize> = indices
                .iter()
                .copied()
                .filter(|&idx| resources[idx].descriptor.is_running())
                .collect();
            if active.len() == 1 {
                return Ok(Some(active[0]));
            }
            let candidates = indices
                .iter()
                .map(|&idx| {
                    let item = &resources[idx];
                    format!(
                        "  {}  {}  {}  {}",
                        item.client.instance(),
                        short_id(&item.descriptor.id),
                        item.descriptor.name.as_deref().unwrap_or("-"),
                        item.descriptor.state_str(),
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            Err(format!(
                "ambiguous target '{query}' matches multiple resources (use a longer ID prefix or --instance):\n{candidates}"
            ))
        }
    }
}

pub(super) fn resolve_sole_running_pty(
    instance_filter: Option<&str>,
) -> Result<DiscoveredResource, String> {
    let resources = collect_resources(instance_filter)?;
    let running_ptys: Vec<usize> = resources
        .iter()
        .enumerate()
        .filter(|(_, item)| item.descriptor.is_running() && item.descriptor.is_tty())
        .map(|(idx, _)| idx)
        .collect();
    match running_ptys.len() {
        0 => Err(
            "no running PTY terminal found; create one with `devshell-worker terminal create` or pass an ID"
                .into(),
        ),
        1 => Ok(resources.into_iter().nth(running_ptys[0]).expect("matched")),
        _ => {
            let list_text = running_ptys
                .iter()
                .map(|&idx| {
                    let item = &resources[idx];
                    format!(
                        "  {}  {}  {}  {}",
                        item.client.instance(),
                        short_id(&item.descriptor.id),
                        item.descriptor.name.as_deref().unwrap_or("-"),
                        item.descriptor.workspace.as_deref().unwrap_or("(stateless)"),
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            Err(format!(
                "multiple running PTY terminals found; pass a target name or ID prefix:\n{list_text}"
            ))
        }
    }
}
