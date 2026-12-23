#!/bin/sh
set -eu

# The invoking Worker owns and terminates bash_run process groups.
# Self-upgrade must be started from an independent terminal or SSH session.
if [ -n "${DEVSHELL_WORKER_TOOL:-}" ] || [ -n "${DEVSHELL_MODEL_CTX_ID:-}" ] || [ -n "${DEVSHELL_MODEL_PARENT_CALL_ID:-}" ]; then
    echo "不支持从 DevShell bash_run 自升级：升级过程中可能回收执行资源。请从独立终端或 SSH 会话执行相同的升级命令。" >&2
    exit 1
fi

step_total=6
step_index=0

step() {
    step_index=$((step_index + 1))
    printf '\n[%s/%s] %s\n' "$step_index" "$step_total" "$1"
}

detail() {
    printf '  %s\n' "$1"
}

require_command() {
    if ! command -v "$1" >/dev/null 2>&1; then
        echo "缺少必需命令：$1" >&2
        exit 1
    fi
}

download() {
    url=$1
    destination=$2
    label=$3
    detail "下载 $label"
    curl_options="--fail --location --show-error --connect-timeout 15 --retry 3 --retry-delay 1 --retry-connrefused --speed-limit 1024 --speed-time 30"
    if [ -t 2 ]; then
        curl $curl_options --progress-bar "$url" --output "$destination"
    else
        curl $curl_options --silent "$url" --output "$destination"
    fi
}

read_sha() {
    awk 'NR == 1 { print $1 }' "$1"
}

verify_sha256() {
    file=$1
    sha_file=$2
    expected=$(read_sha "$sha_file")
    case "$expected" in
        *[!0-9a-fA-F]*|'') echo "无效的 SHA-256 文件：$sha_file" >&2; exit 1 ;;
    esac
    if [ "${#expected}" -ne 64 ]; then
        echo "无效的 SHA-256 长度：$sha_file" >&2
        exit 1
    fi
    if command -v sha256sum >/dev/null 2>&1; then
        actual=$(sha256sum "$file" | awk '{ print $1 }')
    elif command -v shasum >/dev/null 2>&1; then
        actual=$(shasum -a 256 "$file" | awk '{ print $1 }')
    else
        echo "缺少 sha256sum 或 shasum。" >&2
        exit 1
    fi
    if [ "$actual" != "$expected" ]; then
        echo "SHA-256 校验失败：$file" >&2
        exit 1
    fi
}

resolve_bin_relative_path() {
    app_directory=$1
    bin_name=$2
    node - "$app_directory/package.json" "$bin_name" <<'NODE'
const fs = require("fs");
const path = require("path");
const manifestPath = process.argv[2];
const binName = process.argv[3];
const root = path.resolve(path.dirname(manifestPath));
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const entry = manifest?.bin?.[binName];
if (typeof entry !== "string" || entry.trim().length === 0) {
    throw new Error(`Application package does not declare bin.${binName}: ${manifestPath}`);
}
if (path.isAbsolute(entry)) {
    throw new Error(`Application bin.${binName} must be relative: ${entry}`);
}
const absolute = path.resolve(root, entry);
const relative = path.relative(root, absolute);
if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Application bin.${binName} escapes package root: ${entry}`);
}
process.stdout.write(relative.split(path.sep).join("/"));
NODE
}

resolve_cli_relative_path() {
    resolve_bin_relative_path "$1" devshell
}

write_install_metadata() {
    manifest_path=$1
    release_directory=$2
    node - "$manifest_path" "$release_directory" <<'NODE'
const fs = require("fs");
const manifestPath = process.argv[2];
const releaseDirectory = process.argv[3].replace(/\/+$/u, "");
const value = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
value.workerReleaseDirectoryUrl = releaseDirectory;
fs.writeFileSync(manifestPath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
NODE
}

preflight_candidate() {
    app_directory=$1
    home_directory=$2
    current_application_directory=$3
    node --input-type=module - "$app_directory" "$home_directory" "$current_application_directory" <<'NODE'
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const appDirectory = process.argv[2];
const homeDirectory = process.env.PORTABLE_DEVSHELL_HOME?.trim()
    ? undefined
    : process.argv[3] || undefined;
const currentApplicationDirectory = process.argv[4] || undefined;
const controlModule = resolve(
    appDirectory,
    "node_modules/@portable-devshell/control/dist/migration/Control.js",
);
const { preflightControlUpdate } = await import(pathToFileURL(controlModule).href);
const result = await preflightControlUpdate({
    currentApplicationDirectory,
    environment: process.env,
    homeDirectory,
});
process.stdout.write(JSON.stringify(result));
NODE
}

smoke_cli() {
    cli=$1
    failure_label=$2
    smoke_home="$temporary/smoke-home"
    smoke_runtime="$temporary/smoke-runtime"
    mkdir -p "$smoke_home" "$smoke_runtime"
    if ! smoke_output=$(HOME="$smoke_home" \
        XDG_DATA_HOME="$smoke_home/.local/share" \
        PORTABLE_DEVSHELL_HOME="$smoke_home/.devshell" \
        XDG_RUNTIME_DIR="$smoke_runtime" \
        node "$cli" status 2>&1); then
        echo "${failure_label}：CLI 无法启动。" >&2
        printf '%s\n' "$smoke_output" >&2
        return 1
    fi
    case "$smoke_output" in
        *"control: stopped"*) return 0 ;;
        *)
            echo "${failure_label}：CLI status 输出不符合预期。" >&2
            printf '%s\n' "$smoke_output" >&2
            return 1
            ;;
    esac
}

capture_installed_runtime() {
    current_cli=$1
    runtime_restore_control=0
    runtime_restore_instances="$temporary/runtime-restore-instances"
    : > "$runtime_restore_instances"
    if [ ! -f "$current_cli" ]; then
        return 0
    fi

    if ! control_status=$(node "$current_cli" status 2>&1); then
        echo "无法读取安装前的 control 状态；为避免丢失运行实例，安装已取消。" >&2
        printf '%s\n' "$control_status" >&2
        return 1
    fi
    runtime_control_pid=$(printf '%s\n' "$control_status" | awk '/^pid:[[:space:]]+[1-9][0-9]*[[:space:]]*$/ { print $2; exit }')
    case "$control_status" in
        *"control: running"*) runtime_restore_control=1 ;;
        *) return 0 ;;
    esac

    overview_json="$temporary/runtime-overview.json"
    overview_error="$temporary/runtime-overview.err"
    if ! node "$current_cli" overview > "$overview_json" 2> "$overview_error"; then
        echo "无法捕获安装前正在运行的实例；安装已取消。" >&2
        cat "$overview_error" >&2
        return 1
    fi
    if ! node - "$overview_json" > "$runtime_restore_instances" <<'NODE'
const fs = require("fs");
const payload = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (!Array.isArray(payload.instances)) throw new Error("overview result is missing instances");
const restorable = new Set(["running", "starting", "stale"]);
for (const entry of payload.instances) {
    if (typeof entry?.name !== "string" || !entry.name) continue;
    if (entry.snapshot?.reverse !== undefined) continue;
    if (!restorable.has(entry.snapshot?.daemonState)) continue;
    process.stdout.write(`${entry.name}\n`);
}
NODE
    then
        echo "安装前运行态格式无效；安装已取消。" >&2
        return 1
    fi
}

assert_running_control_matches_application() {
    application_directory=$1
    if [ "${runtime_restore_control:-0}" -ne 1 ]; then
        return 0
    fi
    case "${runtime_control_pid:-}" in
        ''|*[!0-9]*)
            echo "无法验证正在运行的 Control PID；安装在停机前取消。" >&2
            return 1
            ;;
    esac
    if ! control_process_running "$runtime_control_pid"; then
        echo "安装前 Control PID $runtime_control_pid 已不存在；安装在停机前取消。" >&2
        return 1
    fi
    command_line=$(ps -p "$runtime_control_pid" -o command= 2>/dev/null || true)
    if ! node - "$application_directory" "$command_line" <<'NODE'
const path = require("path");
const root = path.resolve(process.argv[2]).replaceAll("\\", "/").replace(/\/+$/u, "");
const command = String(process.argv[3] ?? "").replaceAll("\\", "/");
const entries = [
    "node_modules/@portable-devshell/control/dist/server/Daemon.js",
];
if (!entries.some((entry) => command.includes(`${root}/${entry}`))) process.exit(1);
NODE
    then
        echo "正在运行的 Control PID $runtime_control_pid 不属于当前激活的 application generation；安装在停机前取消。" >&2
        return 1
    fi
}

resolve_cli_path() {
    case "$1" in
        /*) printf '%s' "$1" ;;
        *) node -e 'process.stdout.write(require("node:path").resolve(process.argv[1]))' "$1" ;;
    esac
}

run_cli_in_stable_directory() {
    cli_path=$1
    shift
    resolved_cli=$(resolve_cli_path "$cli_path") || return 1
    (
        cd "$home" 2>/dev/null || cd / || exit 1
        exec node "$resolved_cli" "$@"
    )
}

restore_installed_control() {
    cli=$1
    if [ "${runtime_restore_control:-0}" -ne 1 ]; then
        return 0
    fi
    if ! run_cli_in_stable_directory "$cli" start >/dev/null; then
        echo "新版本已安装，但无法恢复安装前运行的 control。" >&2
        return 1
    fi
}

restore_installed_instances() {
    cli=$1
    if [ "${runtime_restore_control:-0}" -ne 1 ]; then
        return 0
    fi
    restore_failed=0
    while IFS= read -r instance; do
        [ -n "$instance" ] || continue
        if ! run_cli_in_stable_directory "$cli" instance start "$instance" >/dev/null; then
            echo "新版本已安装，但无法恢复实例：$instance" >&2
            restore_failed=1
        fi
    done < "$runtime_restore_instances"
    return "$restore_failed"
}

restore_installed_runtime() {
    cli=$1
    restore_installed_control "$cli" || return 1
    restore_installed_instances "$cli"
}

cleanup_control_runtime() {
    pid_file=$1
    rm -f "$pid_file"
    if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
        runtime_directory="$XDG_RUNTIME_DIR/portable-devshell"
    else
        runtime_identity=$(node -p 'typeof process.getuid === "function" ? process.getuid() : (process.env.USER || process.env.USERNAME || "user")')
        runtime_directory="${TMPDIR:-/tmp}/portable-devshell-$runtime_identity"
    fi
    rm -f "$runtime_directory/control.sock"
}

control_process_running() {
    kill -0 "$1" >/dev/null 2>&1
}

wait_for_control_exit() {
    pid=$1
    remaining=$2
    while [ "$remaining" -gt 0 ]; do
        if ! control_process_running "$pid"; then
            return 0
        fi
        sleep 1
        remaining=$((remaining - 1))
    done
    ! control_process_running "$pid"
}

stop_installed_control() {
    current_cli=$1
    pid_file="$devshell_home/control/control.pid"

    if [ -f "$current_cli" ]; then
        if node "$current_cli" stop >/dev/null 2>&1 && [ ! -f "$pid_file" ]; then
            return 0
        fi
        echo "当前 CLI 未能完整停止 control，尝试使用经过验证的 PID 恢复。" >&2
    fi

    if [ ! -f "$pid_file" ]; then
        return 0
    fi

    IFS= read -r control_pid < "$pid_file" || control_pid=
    case "$control_pid" in
        ''|*[!0-9]*) echo "control PID 文件无效：$pid_file" >&2; return 1 ;;
    esac
    if [ "$control_pid" -le 0 ]; then
        echo "control PID 文件无效：$pid_file" >&2
        return 1
    fi

    if ! control_process_running "$control_pid"; then
        cleanup_control_runtime "$pid_file"
        return 0
    fi

    command_line=$(ps -p "$control_pid" -o command= 2>/dev/null || true)
    case "$command_line" in
        *node_modules/@portable-devshell/control/dist/server/Daemon.js*) ;;
        *) echo "拒绝终止 PID ${control_pid}：PID 文件指向的进程不是可验证的 portable-devshell Control daemon。" >&2; return 1 ;;
    esac

    if ! kill -TERM "$control_pid" 2>/dev/null; then
        if ! control_process_running "$control_pid"; then
            cleanup_control_runtime "$pid_file"
            return 0
        fi
        echo "无法向经过验证的 control PID $control_pid 发送终止信号。" >&2
        return 1
    fi
    if ! wait_for_control_exit "$control_pid" 5; then
        if ! kill -KILL "$control_pid" 2>/dev/null && control_process_running "$control_pid"; then
            echo "无法强制终止经过验证的 control PID ${control_pid}。" >&2
            return 1
        fi
        if ! wait_for_control_exit "$control_pid" 2; then
            echo "经过验证的 control PID $control_pid 无法终止。" >&2
            return 1
        fi
    fi
    cleanup_control_runtime "$pid_file"
}

replace_symlink() {
    link_target=$1
    link_path=$2
    temporary_link="$link_path.install-$$"
    rm -f "$temporary_link"
    ln -s "$link_target" "$temporary_link" || return 1
    if ! node -e 'require("node:fs").renameSync(process.argv[1], process.argv[2])' "$temporary_link" "$link_path"; then
        rm -f "$temporary_link"
        return 1
    fi
}

prepare_worker() {
    target=$1
    case "$target" in
        windows-*) asset="devshell-worker-$target.exe"; binary_name="devshell-worker.exe" ;;
        *) asset="devshell-worker-$target"; binary_name="devshell-worker" ;;
    esac
    sha=$(read_sha "$temporary/$asset.sha256")
    worker_directory="$devshell_home/workers/$target/$sha"

    mkdir -p -m 700 "$worker_directory"
    if [ ! -f "$worker_directory/$binary_name" ]; then
        install -m 755 "$temporary/$asset" "$worker_directory/$binary_name.install-$$"
        mv -f "$worker_directory/$binary_name.install-$$" "$worker_directory/$binary_name"
    fi
    verify_sha256 "$worker_directory/$binary_name" "$temporary/$asset.sha256"
    printf '%s\n' "$sha" > "$worker_directory/$binary_name.sha256.install-$$"
    chmod 600 "$worker_directory/$binary_name.sha256.install-$$"
    mv -f "$worker_directory/$binary_name.sha256.install-$$" "$worker_directory/$binary_name.sha256"
}

activate_worker() {
    target=$1
    case "$target" in
        windows-*) asset="devshell-worker-$target.exe"; binary_name="devshell-worker.exe" ;;
        *) asset="devshell-worker-$target"; binary_name="devshell-worker" ;;
    esac
    sha=$(read_sha "$temporary/$asset.sha256")
    replace_symlink "../workers/$target/$sha/$binary_name" "$worker_bin_directory/$asset"
}

backup_worker_aliases() {
    rm -rf "$worker_backup_directory"
    mkdir -p -m 700 "$worker_backup_directory"
    for target in $targets; do
        case "$target" in
            windows-*) asset="devshell-worker-$target.exe" ;;
            *) asset="devshell-worker-$target" ;;
        esac
        path="$worker_bin_directory/$asset"
        if [ -e "$path" ] || [ -L "$path" ]; then
            if ! cp -P "$path" "$worker_backup_directory/$asset"; then
                rm -rf "$worker_backup_directory"
                return 1
            fi
        fi
    done
    path="$worker_bin_directory/devshell-worker"
    if [ -e "$path" ] || [ -L "$path" ]; then
        if ! cp -P "$path" "$worker_backup_directory/devshell-worker"; then
            rm -rf "$worker_backup_directory"
            return 1
        fi
    fi
}

restore_worker_aliases() {
    restore_worker_failed=0
    for target in $targets; do
        case "$target" in
            windows-*) asset="devshell-worker-$target.exe" ;;
            *) asset="devshell-worker-$target" ;;
        esac
        rm -f "$worker_bin_directory/$asset" || restore_worker_failed=1
        if [ -e "$worker_backup_directory/$asset" ] || [ -L "$worker_backup_directory/$asset" ]; then
            cp -P "$worker_backup_directory/$asset" "$worker_bin_directory/$asset" || restore_worker_failed=1
        fi
    done
    rm -f "$worker_bin_directory/devshell-worker" || restore_worker_failed=1
    if [ -e "$worker_backup_directory/devshell-worker" ] || [ -L "$worker_backup_directory/devshell-worker" ]; then
        cp -P "$worker_backup_directory/devshell-worker" "$worker_bin_directory/devshell-worker" || restore_worker_failed=1
    fi
    if [ "$restore_worker_failed" -eq 0 ]; then
        rm -rf "$worker_backup_directory" || restore_worker_failed=1
    fi
    return "$restore_worker_failed"
}

rollback_application() {
    rollback_app_failed=0
    if [ -e "$backup_directory" ] || [ -L "$backup_directory" ]; then
        if rm -rf "$version_directory"; then
            mv "$backup_directory" "$version_directory" || rollback_app_failed=1
        else
            rollback_app_failed=1
        fi
    elif [ "$previous_version_present" -eq 0 ]; then
        rm -rf "$version_directory" || rollback_app_failed=1
    fi
    if [ -n "${previous_current_target:-}" ]; then
        replace_symlink "$previous_current_target" "$current_link" || rollback_app_failed=1
    else
        rm -f "$current_link" || rollback_app_failed=1
    fi
    if ! rm -f "$command_link"; then
        rollback_app_failed=1
    elif [ "${previous_command_kind:-missing}" = symlink ]; then
        replace_symlink "$previous_command_target" "$command_link" || rollback_app_failed=1
    elif [ "${previous_command_kind:-missing}" = file ]; then
        cp -p "$previous_command_backup" "$command_link" || rollback_app_failed=1
    fi
    return "$rollback_app_failed"
}

rollback_installation() {
    rollback_install_failed=0
    if [ "$application_transaction_active" -eq 1 ]; then
        if rollback_application; then
            application_transaction_active=0
        else
            rollback_install_failed=1
        fi
    fi
    if [ "$worker_transaction_active" -eq 1 ]; then
        if restore_worker_aliases; then
            worker_transaction_active=0
        else
            rollback_install_failed=1
        fi
    fi
    return "$rollback_install_failed"
}

repository=${PORTABLE_DEVSHELL_RELEASE_REPOSITORY:-Aromatic05/portable-devshell}
explicit_release_base=${PORTABLE_DEVSHELL_RELEASE_BASE_URL:-}
requested_version=${PORTABLE_DEVSHELL_VERSION:-latest}
home=${HOME:?HOME 未设置}
data_home=${XDG_DATA_HOME:-"$home/.local/share"}
install_root=${PORTABLE_DEVSHELL_INSTALL_ROOT:-"$data_home/portable-devshell"}
bin_directory=${PORTABLE_DEVSHELL_BIN_DIR:-"$home/.local/bin"}
devshell_home=${PORTABLE_DEVSHELL_HOME:-"$home/.devshell"}

step "检查安装环境"
require_command curl
require_command node
require_command tar
require_command install
require_command cp
require_command readlink
require_command ps

node_major=$(node -p 'Number(process.versions.node.split(".")[0])')
if [ "$node_major" -lt 24 ]; then
    echo "portable-devshell 需要 Node.js 24 或更高版本，当前版本为 $(node --version)。" >&2
    exit 1
fi

case $(uname -s) in
    Linux) host_os=linux ;;
    Darwin) host_os=darwin ;;
    *) echo "当前只支持 Linux 和 macOS。" >&2; exit 1 ;;
esac

case $(uname -m) in
    x86_64|amd64) host_arch=x64 ;;
    arm64|aarch64) host_arch=arm64 ;;
    *) echo "不支持的 CPU 架构：$(uname -m)" >&2; exit 1 ;;
esac

host_target="$host_os-$host_arch"
targets="$host_target"
target_count=0
for target in $targets; do
    target_count=$((target_count + 1))
done
detail "Node.js $(node --version)"
detail "宿主平台 $host_target"
detail "预装 Worker：$targets"
detail "其他平台将在首次连接时按需下载"

if [ -n "$explicit_release_base" ]; then
    release_base=${explicit_release_base%/}
elif [ "$requested_version" = latest ]; then
    release_base="https://github.com/$repository/releases/latest/download"
else
    case "$requested_version" in
        v*) tag=$requested_version ;;
        *) tag="v$requested_version" ;;
    esac
    release_base="https://github.com/$repository/releases/download/$tag"
fi

temporary=$(mktemp -d "${TMPDIR:-/tmp}/portable-devshell-install.XXXXXX")
trap 'rm -rf "$temporary"' EXIT HUP INT TERM

app_asset="portable-devshell-app-$host_target.tar.gz"
step "下载应用包（${host_target}）"
download "$release_base/$app_asset" "$temporary/app.tar.gz" "$app_asset"
download "$release_base/$app_asset.sha256" "$temporary/app.sha256" "应用包校验文件"
verify_sha256 "$temporary/app.tar.gz" "$temporary/app.sha256"
detail "应用包 SHA-256 校验通过"

step "下载预装 Worker（$target_count 个）"
for target in $targets; do
    case "$target" in
        windows-*) asset="devshell-worker-$target.exe" ;;
        *) asset="devshell-worker-$target" ;;
    esac
    download "$release_base/$asset" "$temporary/$asset" "$asset"
    download "$release_base/$asset.sha256" "$temporary/$asset.sha256" "$asset.sha256"
    verify_sha256 "$temporary/$asset" "$temporary/$asset.sha256"
    detail "$target 校验通过"
done

step "验证应用包并准备安装"
mkdir -p "$temporary/app"
tar -xzf "$temporary/app.tar.gz" -C "$temporary/app"
manifest="$temporary/app/portable-devshell-install.json"
if [ ! -f "$manifest" ]; then
    echo "发布包缺少 portable-devshell-install.json。" >&2
    exit 1
fi

version=$(node -e 'const fs=require("fs"); const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if(typeof value.version!=="string"||!value.version) process.exit(1); process.stdout.write(value.version)' "$manifest")
candidate_preflight=$(node -e 'const fs=require("fs"); const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); process.stdout.write(value.updatePreflight === true ? "1" : "0")' "$manifest")
if [ -n "$explicit_release_base" ]; then
    worker_release_directory=$release_base
else
    worker_release_directory="https://github.com/$repository/releases/download/v$version"
fi
write_install_metadata "$manifest" "$worker_release_directory"
versions_directory="$install_root/versions"
version_directory="$versions_directory/$version"
staging_directory="$install_root/.staging-$version-$$"
backup_directory="$install_root/.backup-$version-$$"
current_link="$install_root/current"
command_link="$bin_directory/devshell"
worker_bin_directory="$devshell_home/bin"
worker_backup_directory="$install_root/.worker-activation-backup-$$"
persistent_backup_directory="$install_root/.persistent-backup-$version-$$"
extension_data_directory="$data_home/portable-devshell/extension-data"
persistent_backup_ready=0
application_transaction_active=0
worker_transaction_active=0
migration_committed=0
migration_pid=
migration_launching=0
runtime_restore_control=0
runtime_control_pid=
runtime_restore_instances="$temporary/runtime-restore-instances"
runtime_was_stopped=0
candidate_control_restore_attempted=0
previous_version_present=0
if [ -e "$version_directory" ] || [ -L "$version_directory" ]; then
    previous_version_present=1
fi

snapshot_persistent_state() {
    case "$devshell_home" in ''|/|"$home") echo "Unsafe persistent state root." >&2; return 1 ;; esac
    case "$extension_data_directory" in ''|/|"$home") echo "Unsafe Extension data directory." >&2; return 1 ;; esac
    mkdir -m 700 "$persistent_backup_directory" || return 1
    if [ -d "$devshell_home" ]; then
        cp -pR "$devshell_home" "$persistent_backup_directory/devshell" || return 1
        : > "$persistent_backup_directory/had-devshell"
    fi
    if [ -d "$extension_data_directory" ]; then
        cp -pR "$extension_data_directory" "$persistent_backup_directory/extension-data" || return 1
        : > "$persistent_backup_directory/had-extension-data"
    fi
    persistent_backup_ready=1
}

restore_persistent_state() {
    if [ "$persistent_backup_ready" -ne 1 ]; then
        echo "No complete persistent state snapshot; cannot restore." >&2
        return 1
    fi
    rm -rf "$devshell_home" || return 1
    if [ -f "$persistent_backup_directory/had-devshell" ]; then
        cp -pR "$persistent_backup_directory/devshell" "$devshell_home" || return 1
    fi
    rm -rf "$extension_data_directory" || return 1
    if [ -f "$persistent_backup_directory/had-extension-data" ]; then
        cp -pR "$persistent_backup_directory/extension-data" "$extension_data_directory" || return 1
    fi
}

cleanup_installation() {
    status=$?
    trap - EXIT
    trap '' HUP INT TERM
    rollback_blocked=0
    # The migration CLI writes in this Node process. Reap it before touching
    # either generations or persistent state; a second signal cannot interrupt
    # cleanup. If interrupted between launch and PID capture, fail closed.
    if [ -n "$migration_pid" ]; then
        kill -KILL "$migration_pid" 2>/dev/null || :
        wait "$migration_pid" 2>/dev/null || :
        if kill -0 "$migration_pid" 2>/dev/null; then
            echo "迁移子进程尚未退出；保留快照并禁止自动回滚及恢复旧运行态。" >&2
            rollback_blocked=1
            status=1
        fi
    elif [ "$migration_launching" -eq 1 ]; then
        echo "迁移子进程 PID 尚未确认；保留快照并禁止自动回滚及恢复旧运行态。" >&2
        rollback_blocked=1
        status=1
    fi
    # Keep cleanup non-reentrant without passing ignored signals to restored
    # Control/Instance processes (caught traps reset to defaults on exec).
    trap ':' HUP INT TERM
    if [ "$rollback_blocked" -eq 0 ] && [ "$status" -ne 0 ] && [ "$candidate_control_restore_attempted" -eq 1 ] && { [ "$application_transaction_active" -eq 1 ] || [ "$worker_transaction_active" -eq 1 ]; }; then
        if ! stop_installed_control "$command_link"; then
            echo "候选 Control 无法安全停止；为避免让运行进程与磁盘 generation 不一致，拒绝自动回滚。" >&2
            rollback_blocked=1
            status=1
        fi
    fi
    if [ "$rollback_blocked" -eq 0 ] && { [ "$application_transaction_active" -eq 1 ] || [ "$worker_transaction_active" -eq 1 ]; }; then
        if [ "$rollback_blocked" -eq 0 ] && ! rollback_installation; then
            echo "安装回滚未完整完成；备份目录已保留以便人工恢复。" >&2
            status=1
            rollback_blocked=1
        fi
    fi
    if [ "$status" -ne 0 ] && [ "$migration_committed" -eq 1 ] && [ "$rollback_blocked" -eq 0 ]; then
        if restore_persistent_state; then
            migration_committed=0
            detail "持久化数据、数据库 Schema 已恢复为旧版本"
        else
            echo "持久状态回滚失败；快照保留：$persistent_backup_directory" >&2
            rollback_blocked=1
            status=1
        fi
    fi
    if [ "$status" -ne 0 ] && [ "$rollback_blocked" -eq 0 ] && [ "${runtime_was_stopped:-0}" -eq 1 ] && [ "${runtime_restore_control:-0}" -eq 1 ] && [ "$application_transaction_active" -eq 0 ] && [ "$worker_transaction_active" -eq 0 ]; then
        if ! restore_installed_runtime "$current_cli"; then
            echo "安装失败后未能恢复原 control/instance 运行态。" >&2
            status=1
        fi
        runtime_was_stopped=0
    fi
    if [ "$rollback_blocked" -eq 0 ]; then
        rm -rf "$persistent_backup_directory"
    elif [ -d "$persistent_backup_directory" ]; then
        echo "持久状态快照已保留：$persistent_backup_directory" >&2
    fi
    if [ "$worker_transaction_active" -eq 0 ] && [ "$rollback_blocked" -eq 0 ]; then
        rm -rf "$worker_backup_directory"
    fi
    rm -rf "$temporary"
    exit "$status"
}
trap cleanup_installation EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

rm -rf "$staging_directory" "$backup_directory" "$worker_backup_directory"
mkdir -p -m 700 "$install_root" "$versions_directory" "$worker_bin_directory" "$staging_directory"
mkdir -p "$bin_directory"
cp -R "$temporary/app/." "$staging_directory/"
cli_relative_path=$(resolve_cli_relative_path "$staging_directory")
staging_cli="$staging_directory/$cli_relative_path"
if [ ! -f "$staging_cli" ]; then
    echo "应用包声明的 CLI 不存在：$staging_cli" >&2
    exit 1
fi
chmod 755 "$staging_cli"
if ! smoke_cli "$staging_cli" "安装前验证失败"; then
    exit 1
fi
detail "CLI 入口和运行时依赖验证通过"
migration_required=0
if [ "$candidate_preflight" -eq 1 ]; then
    current_application_directory=
    if [ -f "$current_link/package.json" ]; then
        current_application_directory=$current_link
    fi
    if ! preflight_json=$(preflight_candidate "$staging_directory" "$home" "$current_application_directory"); then
        echo "候选版本 compatibility preflight 失败；安装在停机前取消。" >&2
        exit 1
    fi
    migration_required=$(node -e 'const value=JSON.parse(process.argv[1]); process.stdout.write(value.migration?.required ? "1" : "0")' "$preflight_json")
    rollback_feasible=$(node -e 'const value=JSON.parse(process.argv[1]); process.stdout.write(value.rollback?.feasible === false ? "0" : "1")' "$preflight_json")
    checked_extensions=$(node -e 'const value=JSON.parse(process.argv[1]); process.stdout.write(String(value.extensions?.checkedGenerations ?? 0))' "$preflight_json")
    detail "Compatibility preflight 通过：检查 Extension generation ${checked_extensions} 个"
    if [ "$migration_required" -eq 1 ]; then
        detail "候选版本需要 persistent migration"
    fi
    if [ "$rollback_feasible" -eq 0 ]; then
        detail "Compatibility preflight：升级前需要创建状态快照以支持回滚"
    fi
fi

for target in $targets; do
    detail "预安装 $target Worker"
    prepare_worker "$target"
done
backup_worker_aliases
previous_current_target=
previous_command_kind=missing
previous_command_target=
previous_command_backup="$temporary/devshell-command-backup"
if [ -L "$current_link" ]; then
    previous_current_target=$(readlink "$current_link")
fi
if [ -L "$command_link" ]; then
    previous_command_kind=symlink
    previous_command_target=$(readlink "$command_link")
elif [ -f "$command_link" ]; then
    previous_command_kind=file
    cp -p "$command_link" "$previous_command_backup"
elif [ -e "$command_link" ]; then
    echo "现有 devshell 命令不是普通文件或符号链接：$command_link" >&2
    exit 1
fi

step "停止旧版本并切换安装"
current_cli=
activated_application_directory=
if [ -f "$current_link/package.json" ]; then
    current_cli_relative_path=$(resolve_cli_relative_path "$current_link")
    current_cli=$(node -e 'process.stdout.write(require("fs").realpathSync(process.argv[1]))' "$current_link/$current_cli_relative_path")
    activated_application_directory=$(node -e 'process.stdout.write(require("fs").realpathSync(process.argv[1]))' "$current_link")
fi
if ! capture_installed_runtime "$current_cli"; then
    exit 1
fi
if [ -z "${runtime_control_pid:-}" ] && [ -f "$devshell_home/control/control.pid" ]; then
    IFS= read -r runtime_control_pid < "$devshell_home/control/control.pid" || runtime_control_pid=
fi
if [ "$runtime_restore_control" -eq 1 ]; then
    if [ -z "$activated_application_directory" ] || ! assert_running_control_matches_application "$activated_application_directory"; then
        exit 1
    fi
elif [ -n "${runtime_control_pid:-}" ] && control_process_running "$runtime_control_pid"; then
    echo "Control PID $runtime_control_pid 仍在运行但 RPC 不可用；安装在停机前取消。" >&2
    exit 1
fi
if ! stop_installed_control "$current_cli"; then
    echo "无法安全停止当前 control daemon，安装已取消。" >&2
    exit 1
fi
if [ "$runtime_restore_control" -eq 1 ]; then
    runtime_was_stopped=1
fi

if [ -n "$current_cli" ] || [ "$migration_required" -eq 1 ]; then
    # New Extension generations can update their Host Databases on startup
    # even when the Control/Audit schema is already current.
    detail "生成旧持久状态快照，用于候选扩展迁移或启动失败后的完整回滚"
    if ! snapshot_persistent_state; then
        echo "持久状态快照不完整；取消升级。" >&2
        exit 1
    fi
fi

worker_transaction_active=1
for target in $targets; do
    detail "激活 $target Worker"
    activate_worker "$target"
done
replace_symlink "devshell-worker-$host_target" "$worker_bin_directory/devshell-worker"
application_transaction_active=1
if [ -e "$version_directory" ] || [ -L "$version_directory" ]; then
    mv "$version_directory" "$backup_directory"
fi

if ! mv "$staging_directory" "$version_directory"; then
    rollback_installation
    exit 1
fi
if ! replace_symlink "versions/$version" "$current_link" || ! replace_symlink "$current_link/$cli_relative_path" "$command_link"; then
    echo "无法激活新版本，正在恢复原安装。" >&2
    rollback_installation
    exit 1
fi

step "验证安装结果"
if ! smoke_cli "$command_link" "安装结果验证失败"; then
    echo "新版本未通过启动验证，正在恢复原安装。" >&2
    rollback_installation
    exit 1
fi
if [ "$migration_required" -eq 1 ]; then
    detail "执行候选版本 persistent migration"
    # A domain can commit before the child exits. Arm snapshot restoration
    # before launch, including interruption before the first durable write.
    migration_committed=1
    migration_launching=1
    node "$command_link" migrate >/dev/null &
    migration_pid=$!
    migration_launching=0
    if ! wait "$migration_pid"; then
        echo "候选版本 migration 失败，正在恢复原安装。" >&2
        exit 1
    fi
    migration_pid=
    detail "Persistent migration 已完成；旧数据快照保留至 Control/Instance 验收结束"
fi
if [ "$persistent_backup_ready" -eq 1 ]; then
    # The candidate may now mutate Extension state without an explicit
    # central schema migration. Treat those writes as requiring data rollback.
    migration_committed=1
fi
if [ "$runtime_restore_control" -eq 1 ]; then
    candidate_control_restore_attempted=1
fi
if ! restore_installed_control "$command_link"; then
    echo "候选 Control 无法恢复真实运行态，正在回滚旧程序及持久状态。" >&2
    exit 1
fi
detail "已安装命令可以正常启动"
if ! restore_installed_instances "$command_link"; then
    echo "新 Control 已恢复，但一个或多个安装前运行的实例无法恢复。" >&2
    if [ "$persistent_backup_ready" -eq 1 ]; then
        echo "尝试安全停止候选并恢复旧程序及持久状态。" >&2
    else
        echo "候选实例可能已访问持久状态且没有一致快照；禁止自动降级。" >&2
        application_transaction_active=0
        worker_transaction_active=0
        runtime_was_stopped=0
    fi
    exit 1
fi
application_transaction_active=0
worker_transaction_active=0
runtime_was_stopped=0
rm -rf "$backup_directory" "$worker_backup_directory"
if [ "$runtime_restore_control" -eq 1 ]; then
    restored_instance_count=$(grep -c . "$runtime_restore_instances" || true)
    detail "已恢复 Control 和 ${restored_instance_count} 个安装前运行的实例"
fi

printf '\n已安装 portable-devshell %s。\n' "$version"
echo "命令：$command_link"
echo "已预装 Worker：$targets"
echo "其他 Worker：首次连接对应平台时按需下载并校验"
echo "下一步："
if [ "$runtime_restore_control" -ne 1 ]; then
    echo "  $command_link start"
fi
echo "  $command_link tui"
case :${PATH:-}: in
    *:"$bin_directory":*) ;;
    *)
        echo "PATH 尚未包含 ${bin_directory}。"
        echo "当前 shell 可执行：export PATH=\"$bin_directory:\$PATH\""
        echo "并将同一行加入 ~/.bashrc、~/.zshrc 或对应 shell 配置。"
        ;;
esac
