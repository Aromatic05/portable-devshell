mod capability;
mod cli;
mod daemon;
mod host;
pub(crate) use devshell_worker_core::instance;
#[cfg(test)]
mod testing;
#[cfg(test)]
mod transport_tests;
pub(crate) use devshell_tools as tool;
pub(crate) use devshell_transport as transport;

use instance::InstanceName;

fn main() {
    if let Some(result) = capability::rpc::command::client::try_run_shim() {
        match result {
            Ok(code) => std::process::exit(code),
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        }
    }
    match run() {
        Ok(output) => {
            if !output.is_empty() {
                println!("{output}");
            }
        }
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    }
}

fn run() -> Result<String, String> {
    #[cfg(windows)]
    if let Some(instance) = std::env::var_os("DEVSHELL_WORKER_INTERNAL_PROCESS_HOST") {
        let instance = InstanceName::parse(&instance.to_string_lossy())?;
        let preferred = instance::storage::InstancePaths::resolve(&instance)
            .ok()
            .map(|paths| paths.instance_root);
        let _ = host::home::set_stable_working_directory(preferred.as_deref());
        capability::process::host::serve(&instance)?;
        return Ok(String::new());
    }
    if let Some(raw_instance) = std::env::var_os(daemon::process::INTERNAL_INSTANCE_ENV) {
        let raw_instance = raw_instance
            .into_string()
            .map_err(|_| "internal daemon instance name is not valid utf-8".to_string())?;
        let instance = InstanceName::parse(&raw_instance)?;
        let preferred = instance::storage::InstancePaths::resolve(&instance)
            .ok()
            .map(|paths| paths.instance_root);
        let _ = host::home::set_stable_working_directory(preferred.as_deref());
        if let Err(error) = daemon::server::serve(instance.clone()) {
            if let Ok(paths) = instance::storage::InstancePaths::resolve(&instance) {
                let _ = daemon::log::append_log(&paths, &format!("daemon failed: {error}"));
            }
            return Err(error);
        }
        return Ok(String::new());
    }

    cli::run()
}
