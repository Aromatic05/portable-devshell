use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

use devshell_worker_core::process_host::{ExecutionEnvResolver, ProcessHostFactory};

use crate::capability::artifact::store::ArtifactStore;
use crate::capability::execution::ExecutionConfig;
use crate::capability::process::client::LocalProcessHostFactory;
use crate::capability::rpc::command::client::ModelDevshellShim;
use crate::instance::runtime::WorkerRuntimeContext;
use crate::instance::storage::InstancePaths;
use crate::tool::bash::run::BashRunTool;
use crate::tool::file::FileToolState;
use crate::tool::file::edit::FileEditTool;
use crate::tool::file::read::FileReadTool;
use crate::tool::file::search::glob::FileGlobTool;
use crate::tool::file::search::grep::FileGrepTool;
use crate::tool::{ToolCommandEnvironmentProvider, ToolError, ToolRegistry};
use crate::transport::endpoint::channel::EndpointPaths;

struct EnvExecutionEnvResolver;

impl ExecutionEnvResolver for EnvExecutionEnvResolver {
    fn resolve_env(
        &self,
        cwd: &Path,
    ) -> Result<Option<BTreeMap<String, Option<String>>>, (&'static str, String)> {
        let execution =
            ExecutionConfig::from_env().map_err(|error| ("execution.invalidConfig", error))?;
        match execution {
            Some(config) => config
                .environment(cwd)
                .map(Some)
                .map_err(|error| ("execution.providerFailed", error)),
            None => Ok(None),
        }
    }
}

pub fn builtin_registry(
    _instance_paths: &InstancePaths,
    socket_paths: &EndpointPaths,
    runtime: &WorkerRuntimeContext,
    artifacts: Arc<ArtifactStore>,
) -> Result<ToolRegistry, ToolError> {
    let mut registry = ToolRegistry::new();
    let files = FileToolState::new();
    let model_devshell: Arc<dyn ToolCommandEnvironmentProvider> = Arc::new(
        ModelDevshellShim::prepare(socket_paths)
            .map_err(|error| ToolError::new("devshell.command.shimUnavailable", error))?,
    );
    let process_host: Arc<dyn ProcessHostFactory> = Arc::new(LocalProcessHostFactory);
    let execution_env: Arc<dyn ExecutionEnvResolver> = Arc::new(EnvExecutionEnvResolver);
    registry.register(Arc::new(BashRunTool::new(
        Arc::clone(&artifacts),
        Arc::clone(&model_devshell),
        Arc::clone(&process_host),
        execution_env,
        Arc::clone(&files),
        runtime.instance.clone(),
    )?) as Arc<_>)?;
    registry.register(Arc::new(FileReadTool::new(
        Arc::clone(&files),
        Arc::clone(&artifacts),
    )) as Arc<_>)?;
    registry.register(Arc::new(FileEditTool::new(Arc::clone(&files))) as Arc<_>)?;
    registry.register(Arc::new(FileGlobTool::new(Arc::clone(&files))) as Arc<_>)?;
    registry.register(Arc::new(FileGrepTool::new(Arc::clone(&files))) as Arc<_>)?;
    crate::tool::process::task::register_tools(
        &mut registry,
        &runtime.instance,
        Arc::clone(&process_host),
        Arc::clone(&artifacts),
        Arc::clone(&files),
    )?;
    crate::tool::process::terminal::register_tools(
        &mut registry,
        &runtime.instance,
        process_host,
    )?;
    Ok(registry)
}
