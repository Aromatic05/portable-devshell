#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::Arc;
    use std::thread;
    use std::time::{Duration, Instant};
    use crate::capability::rpc::router::RpcRouter;
    use crate::instance::storage::InstancePaths;
    use crate::instance::{InstanceLock, InstanceName, WorkerReverseConfig};
    use crate::transport::reverse::{ReverseConnector, state};
    use crate::capability::artifact::payload::ArtifactPayloadStore;
    use crate::capability::artifact::receive::ArtifactReceiveStore;
    use crate::capability::artifact::store::ArtifactStore;
    use crate::capability::rpc::request::RpcRequest;
    use crate::instance::runtime::{PlatformInfo, WorkerRuntimeContext};
    use crate::instance::sandbox::SecurityMode;
    use crate::instance::storage::ExtensionResourceStore;
    use crate::instance::{build_config, write_config};
    use crate::tool::ToolRegistry;
    use std::sync::atomic::Ordering;

    pub(super) fn test_router(
        root: &std::path::Path,
        config: crate::instance::WorkerConfig,
    ) -> Arc<RpcRouter> {
        let artifacts = ArtifactStore::new(root.join("artifacts")).unwrap();
        let payloads = ArtifactPayloadStore::new(root.join("payloads"), artifacts).unwrap();
        let receives = ArtifactReceiveStore::new(root.join("receives")).unwrap();
        let runtime = WorkerRuntimeContext {
            instance: InstanceName::parse(&config.instance).unwrap(),
            platform: PlatformInfo {
                os: std::env::consts::OS,
                arch: std::env::consts::ARCH,
            },
            security_mode: SecurityMode::Disabled,
            worker_sha256: None,
        };
        Arc::new(RpcRouter::new(
            config,
            runtime,
            Arc::new(ToolRegistry::new()),
            payloads,
            receives,
            Arc::new(ExtensionResourceStore::new(root.join("resources"))),
        ))
    }

    #[test]
    fn initialization_failure_keeps_connector_alive_for_fresh_failures_and_config_repair() {
        let root = crate::testing::temp_dir();
        let instance = InstanceName::parse("reverse-init-fixture").unwrap();
        let state_dir = root.path().join("state");
        let logs_dir = root.path().join("logs");
        fs::create_dir_all(&state_dir).unwrap();
        fs::create_dir_all(&logs_dir).unwrap();
        let paths = InstancePaths {
            home_root: root.path().to_path_buf(),
            instance_root: root.path().to_path_buf(),
            artifacts_dir: root.path().join("artifacts"),
            config_file: root.path().join("config.toml"),
            log_file: logs_dir.join("worker.log"),
            pid_file: state_dir.join("worker.pid"),
            lock_file: state_dir.join("worker.lock"),
            daemon_lock_file: state_dir.join("worker-daemon.lock"),
            state_dir,
            logs_dir,
        };
        let mut config = build_config(&instance).unwrap();
        config.reverse = Some(WorkerReverseConfig {
            spki_sha256: None,
            controller_url: "http://127.0.0.1:1".into(),
            device_token: "fixture-token".into(),
            generation: 0,
            proxy_url: Some("https://127.0.0.1:8443".into()),
            pending_migration_receipts: Vec::new(),
        });
        write_config(&paths, &config).unwrap();
        let router = test_router(root.path(), config.clone());
        let signal = router.reverse_reconnect_signal();
        let connector = ReverseConnector::new(
            instance,
            paths.clone(),
            config.reverse.clone().unwrap(),
            root.path().join("unused.sock"),
            Arc::clone(&router) as Arc<dyn devshell_worker_core::rpc::RpcDispatcher>,
            Arc::clone(&signal),
        )
        .spawn();
        let observe = |baseline, expected: &str| {
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                assert!(
                    !connector.is_finished(),
                    "connector exited after initialization failure"
                );
                if let Some(status) = state::read(&paths)
                    && status.generation > baseline
                    && status.state == expected
                {
                    assert_eq!(status.pid, std::process::id());
                    return status;
                }
                assert!(
                    Instant::now() < deadline,
                    "no fresh {expected}: {:?}",
                    state::read(&paths)
                );
                thread::sleep(Duration::from_millis(10));
            }
        };
        // No IPC listener is needed: exercise the real connector, persistence,
        // lifecycle lock and the same reconnect signal consumed by the RPC.
        let first = observe(0, "failed");
        assert!(
            first
                .last_error
                .unwrap()
                .contains("unsupported reverse proxy URL scheme: https")
        );
        let reconnect = || {
            let _lock = InstanceLock::acquire(&paths).unwrap();
            let baseline = state::generation(&paths);
            signal.store(true, Ordering::SeqCst);
            baseline
        };
        let second = observe(reconnect(), "failed");
        assert!(second.generation > first.generation);
        assert!(
            second
                .last_error
                .unwrap()
                .contains("unsupported reverse proxy URL scheme: https")
        );
        config.reverse.as_mut().unwrap().proxy_url = None;
        write_config(&paths, &config).unwrap();
        let recovered = observe(reconnect(), "reconnecting");
        assert!(
            recovered
                .last_error
                .unwrap()
                .contains("failed to connect reverse connection")
        );
        // The repaired, ordinary-offline connector retries without another
        // explicit signal and never turns an offline attempt into Failed.
        observe(recovered.generation, "reconnecting");
        router.dispatch_control(RpcRequest::request(
            "stop-fixture",
            "worker.stop",
            serde_json::json!({}),
        ));
        connector.join().unwrap();
    }
}
