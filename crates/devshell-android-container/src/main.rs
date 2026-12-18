mod bootstrap;
mod container;
mod extract;
mod rootfs_fs;
mod tty_bridge;

use std::path::PathBuf;

use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(
    name = "devshell-android-container",
    version,
    about = "Minimal rootful Linux container runtime for Portable DevShell on Android"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Extract a .tar.gz / .tar.zst / .tar Arch Linux rootfs archive cleanly on Android.
    ExtractRootfs {
        #[arg(long)]
        archive: PathBuf,
        #[arg(long)]
        dest: PathBuf,
        #[arg(long)]
        mirror: Option<String>,
        #[arg(long)]
        arch: Option<String>,
    },
    /// Prepare an unpacked Arch Linux rootfs for Android kernel execution.
    BootstrapConfig {
        #[arg(long)]
        rootfs: PathBuf,
        #[arg(long)]
        mirror: Option<String>,
        #[arg(long)]
        username: Option<String>,
        #[arg(long)]
        arch: Option<String>,
    },
    /// Start the isolated rootful container supervisor.
    Start {
        #[arg(long)]
        rootfs: PathBuf,
        #[arg(long)]
        state_dir: PathBuf,
        #[arg(long, default_value = "devshell-arch")]
        hostname: String,
        #[arg(long, default_value_t = false)]
        bind_storage: bool,
        #[arg(long)]
        mirror: Option<String>,
        #[arg(long)]
        username: Option<String>,
        #[arg(long)]
        arch: Option<String>,
        #[arg(long, default_value_t = false)]
        optimize_android: bool,
    },
    /// Update the packaged CLI without restarting the container or its terminals.
    SyncWorker {
        #[arg(long)]
        rootfs: PathBuf,
        #[arg(long)]
        worker_bin: PathBuf,
    },
    /// Enter a running container's mount/UTS/IPC namespaces and exec a shell or command.
    Enter {
        #[arg(long)]
        state_dir: PathBuf,
        #[arg(long, default_value = "root")]
        user: String,
        #[arg(long)]
        cwd: Option<String>,
        #[arg(long = "env")]
        envs: Vec<String>,
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        command: Vec<String>,
    },
    /// Stop all processes inside the container and release its mount namespace.
    Stop {
        #[arg(long)]
        state_dir: PathBuf,
    },
    /// Print JSON container status.
    Status {
        #[arg(long)]
        state_dir: PathBuf,
    },
    /// Atomically sync DNS servers into <rootfs>/etc/resolv.conf.
    SyncDns {
        #[arg(long)]
        rootfs: PathBuf,
        #[arg(long, value_delimiter = ',')]
        servers: Vec<String>,
    },
    /// Bridge local PTY stdio to an authenticated 127.0.0.1 loopback terminal socket.
    TtyBridge {
        #[arg(long)]
        port: u16,
        #[arg(long)]
        token: String,
    },
}

fn main() {
    let cli = Cli::parse();
    let result = match cli.command {
        Commands::ExtractRootfs {
            archive,
            dest,
            mirror,
            arch,
        } => extract::extract_rootfs(&archive, &dest, mirror.as_deref(), arch.as_deref())
            .map(|()| serde_json::json!({ "ok": true }).to_string()),
        Commands::BootstrapConfig {
            rootfs,
            mirror,
            username,
            arch,
        } => bootstrap::prepare_arch_rootfs(
            &rootfs,
            mirror.as_deref(),
            username.as_deref(),
            arch.as_deref(),
        )
        .map(|()| serde_json::json!({ "ok": true }).to_string()),
        Commands::Start {
            rootfs,
            state_dir,
            hostname,
            bind_storage,
            mirror,
            username,
            arch,
            optimize_android,
        } => container::start(container::StartOptions {
            rootfs,
            state_dir,
            hostname,
            bind_storage,
            mirror_url: mirror,
            username,
            arch_hint: arch,
            optimize_android,
        })
        .and_then(|status| serde_json::to_string(&status).map_err(|e| e.to_string())),
        Commands::SyncWorker { rootfs, worker_bin } => rootfs_fs::RootfsDir::open(&rootfs)
            .and_then(|root| {
                root.copy_file_atomic(&worker_bin, "usr/local/bin/devshell-worker", 0o755)
            })
            .map(|()| serde_json::json!({ "ok": true }).to_string()),
        Commands::Enter {
            state_dir,
            user,
            cwd,
            envs,
            command,
        } => parse_envs(envs).and_then(|parsed_envs| {
            container::enter(container::EnterOptions {
                state_dir,
                user,
                cwd,
                envs: parsed_envs,
                command,
            })
            .map(|()| String::new())
        }),
        Commands::Stop { state_dir } => container::stop(&state_dir)
            .map(|stopped| serde_json::json!({ "ok": true, "stopped": stopped }).to_string()),
        Commands::Status { state_dir } => container::status(&state_dir)
            .and_then(|status| serde_json::to_string(&status).map_err(|e| e.to_string())),
        Commands::SyncDns { rootfs, servers } => bootstrap::sync_dns(&rootfs, &servers)
            .map(|()| serde_json::json!({ "ok": true }).to_string()),
        Commands::TtyBridge { port, token } => {
            tty_bridge::run(port, &token).map(|()| String::new())
        }
    };

    match result {
        Ok(output) => {
            if !output.is_empty() {
                println!("{output}");
            }
        }
        Err(err) => {
            eprintln!("{err}");
            std::process::exit(1);
        }
    }
}

fn parse_envs(raw: Vec<String>) -> Result<Vec<(String, String)>, String> {
    let mut parsed = Vec::with_capacity(raw.len());
    for item in raw {
        let Some((key, value)) = item.split_once('=') else {
            return Err(format!("invalid --env entry '{item}', expected KEY=VALUE"));
        };
        if key.is_empty() {
            return Err("environment variable key must not be empty".to_string());
        }
        parsed.push((key.to_string(), value.to_string()));
    }
    Ok(parsed)
}
