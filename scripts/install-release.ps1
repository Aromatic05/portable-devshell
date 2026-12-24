Set-StrictMode -Version Latest
$Utf8NoBom = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = $Utf8NoBom
$OutputEncoding = $Utf8NoBom
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# The executing Worker owns shell processes and will terminate the installer
# when self-upgrade retires that Worker.
if ($env:DEVSHELL_WORKER_TOOL -or $env:DEVSHELL_MODEL_CTX_ID -or $env:DEVSHELL_MODEL_PARENT_CALL_ID) {
    throw "不支持从 DevShell bash_run 自升级：升级过程中可能回收执行资源。请从独立终端或 SSH 会话执行相同的升级命令。"
}
$script:InstallStep = 0
$script:InstallStepTotal = 6

function Write-InstallStep([string]$Message) {
    $script:InstallStep += 1
    Write-Host ""
    Write-Host "[$($script:InstallStep)/$script:InstallStepTotal] $Message"
}

function Write-InstallDetail([string]$Message) {
    Write-Host "  $Message"
}

function Get-EnvironmentValue([string]$Name, [string]$DefaultValue) {
    $value = [Environment]::GetEnvironmentVariable($Name)
    if ([string]::IsNullOrWhiteSpace($value)) { return $DefaultValue }
    return $value
}

function Get-ReleaseBase {
    $explicit = [Environment]::GetEnvironmentVariable("PORTABLE_DEVSHELL_RELEASE_BASE_URL")
    if (-not [string]::IsNullOrWhiteSpace($explicit)) { return $explicit.TrimEnd('/') }
    $repository = Get-EnvironmentValue "PORTABLE_DEVSHELL_RELEASE_REPOSITORY" "Aromatic05/portable-devshell"
    $requested = Get-EnvironmentValue "PORTABLE_DEVSHELL_VERSION" "latest"
    if ($requested -eq "latest") { return "https://github.com/$repository/releases/latest/download" }
    $tag = if ($requested.StartsWith("v")) { $requested } else { "v$requested" }
    return "https://github.com/$repository/releases/download/$tag"
}

function Download-File([string]$Url, [string]$Destination) {
    Write-InstallDetail "下载 $(Split-Path -Leaf $Destination)"
    $uri = $null
    if ([Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$uri) -and $uri.IsFile) {
        Copy-Item -Force -LiteralPath $uri.LocalPath -Destination $Destination
        return
    }
    for ($attempt = 1; $attempt -le 3; $attempt += 1) {
        try {
            Invoke-WebRequest -UseBasicParsing -TimeoutSec 300 -Uri $Url -OutFile $Destination
            return
        } catch {
            if ($attempt -eq 3) { throw }
            Write-InstallDetail "下载失败，1 秒后重试（$attempt/3）"
            Start-Sleep -Seconds 1
        }
    }
}

# Windows bsdtar can lose both Unicode argv and UTF-8 member names through
# its locale conversion. Node uses Unicode Windows filesystem APIs directly.
# Keep this payload ASCII so Windows PowerShell 5.1 can also load it safely.
function Expand-ApplicationArchive([string]$Archive, [string]$Destination) {
    $script = @'
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, open, readdir } from "node:fs/promises";
import path from "node:path";
import { createGunzip } from "node:zlib";

const [archive, destination] = process.argv.slice(2);
const root = path.resolve(destination);
if (!(await lstat(root)).isDirectory() || (await lstat(root)).isSymbolicLink() ||
    (await readdir(root)).length !== 0) throw new Error("Extraction requires an empty real directory");
const input = createReadStream(archive);
const unzip = createGunzip();
input.on("error", error => unzip.destroy(error));
input.pipe(unzip);
const chunks = unzip[Symbol.asyncIterator]();
let pending = Buffer.alloc(0);
async function read(size) {
    const result = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
        if (!pending.length) {
            const next = await chunks.next();
            if (next.done) throw new Error("Truncated tar archive");
            pending = next.value;
        }
        const count = Math.min(size - offset, pending.length);
        pending.copy(result, offset, 0, count);
        pending = pending.subarray(count);
        offset += count;
    }
    return result;
}
const utf8 = new TextDecoder("utf-8", { fatal: true });
const text = bytes => utf8.decode(bytes.subarray(0, bytes.indexOf(0) < 0 ? bytes.length : bytes.indexOf(0)));
function octal(bytes) {
    const value = text(bytes).trim();
    if (!/^[0-7]+$/.test(value)) throw new Error("Invalid tar number");
    const number = Number.parseInt(value, 8);
    if (!Number.isSafeInteger(number)) throw new Error("Oversized tar number");
    return number;
}
function pax(bytes) {
    const values = Object.create(null);
    for (let offset = 0; offset < bytes.length;) {
        const space = bytes.indexOf(32, offset);
        const digits = bytes.subarray(offset, space).toString("ascii");
        const length = Number(digits);
        if (space < offset || !/^[1-9][0-9]*$/.test(digits) ||
            !Number.isSafeInteger(length) || length <= space - offset + 1 ||
            offset + length > bytes.length || bytes[offset + length - 1] !== 10) {
            throw new Error("Invalid PAX record");
        }
        const record = utf8.decode(bytes.subarray(space + 1, offset + length - 1));
        const equals = record.indexOf("=");
        if (equals < 1) throw new Error("Invalid PAX key");
        const key = record.slice(0, equals);
        if (/sparse/i.test(key) || (key === "SCHILY.filetype" && record.slice(equals + 1) === "sparse")) {
            throw new Error("Sparse tar entries are unsupported");
        }
        values[key] = record.slice(equals + 1);
        offset += length;
    }
    return values;
}
function memberPath(name) {
    // Apply Windows rules even in the Linux payload tests: reject traversal,
    // drive/UNC paths, ADS, device names and Win32-normalized aliases.
    if (!name || [...name].some(character => character.charCodeAt(0) < 32) ||
        /[\\:<>"|?*]/u.test(name) || name.startsWith("/")) {
        throw new Error("Unsafe tar path: " + name);
    }
    const parts = name.split("/").filter(part => part !== "." && part !== "");
    if (parts.some(part => part === ".." || /[. ]$/u.test(part) ||
        /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/iu.test(part))) {
        throw new Error("Unsafe tar path: " + name);
    }
    return path.join(root, ...parts);
}
async function directory(target) {
    const relative = path.relative(root, target);
    let current = root;
    for (const part of relative ? relative.split(path.sep) : []) {
        current = path.join(current, part);
        await mkdir(current).catch(error => { if (error.code !== "EEXIST") throw error; });
        const info = await lstat(current);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Unsafe tar directory");
    }
}
const files = new Set();
let globalPax = Object.create(null), localPax = Object.create(null), longName, longLink;
try {
    while (true) {
        const header = await read(512);
        if (header.every(byte => byte === 0)) {
            if (!(await read(512)).every(byte => byte === 0)) throw new Error("Invalid tar terminator");
            // Drain gzip to validate its CRC, and reject hidden appended entries.
            if (pending.some(byte => byte !== 0)) throw new Error("Trailing tar data");
            for await (const chunk of { [Symbol.asyncIterator]: () => chunks }) {
                if (chunk.some(byte => byte !== 0)) throw new Error("Trailing tar data");
            }
            break;
        }
        const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
        if (checksum !== octal(header.subarray(148, 156))) throw new Error("Invalid tar checksum");
        const type = String.fromCharCode(header[156] || 48);
        let size = octal(header.subarray(124, 136));
        if (["x", "g", "L", "K"].includes(type)) {
            if (size > 1024 * 1024) throw new Error("Oversized tar metadata");
            const data = await read(size);
            await read((512 - size % 512) % 512);
            if (type === "L") longName = text(data);
            else if (type === "K") longLink = text(data);
            else if (type === "g") Object.assign(globalPax, pax(data));
            else Object.assign(localPax, pax(data));
            continue;
        }
        if (!["0", "1", "5"].includes(type)) throw new Error("Unsupported tar entry type: " + type);
        const attributes = { ...globalPax, ...localPax };
        if (attributes.size !== undefined) {
            if (!/^[0-9]+$/.test(attributes.size)) throw new Error("Invalid PAX size");
            size = Number(attributes.size);
            if (!Number.isSafeInteger(size)) throw new Error("Oversized PAX entry");
        }
        const prefix = header.subarray(257, 263).equals(Buffer.from("ustar\0"))
            ? text(header.subarray(345, 500)) : "";
        const name = attributes.path ?? longName ?? ((prefix ? prefix + "/" : "") + text(header.subarray(0, 100)));
        const target = memberPath(name);
        localPax = Object.create(null);
        const linkName = attributes.linkpath ?? longLink ?? text(header.subarray(157, 257));
        longName = longLink = undefined;
        if (type === "5") {
            if (size !== 0) throw new Error("Nonempty tar directory");
            await directory(target);
        } else if (type === "1") {
            // pnpm deploy can contain hardlinked files. Materialize a copy of
            // an already extracted file; never create filesystem links.
            const source = memberPath(linkName);
            if (size !== 0 || !files.has(source)) throw new Error("Unsafe tar hardlink");
            await directory(path.dirname(target));
            await copyFile(source, target, constants.COPYFILE_EXCL);
            files.add(target);
        } else {
            if (target === root) throw new Error("Invalid tar file path");
            await directory(path.dirname(target));
            // Never follow or overwrite a link or a duplicate archive member.
            const file = await open(target, "wx");
            try {
                for (let remaining = size; remaining > 0;) {
                    const data = await read(Math.min(remaining, 64 * 1024));
                    await file.writeFile(data);
                    remaining -= data.length;
                }
            } finally { await file.close(); }
            files.add(target);
            await read((512 - size % 512) % 512);
        }
    }
} finally {
    input.destroy();
    unzip.destroy();
}
'@
    $scriptPath = Join-Path ([IO.Path]::GetTempPath()) ("portable-devshell-extract-" + [Guid]::NewGuid().ToString("N") + ".mjs")
    try {
        [IO.File]::WriteAllText($scriptPath, $script, [Text.UTF8Encoding]::new($false))
        & node $scriptPath $Archive $Destination
        if ($LASTEXITCODE -ne 0) { throw "无法解压 portable-devshell 应用包。" }
    } finally {
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $scriptPath
    }
}

function Set-InstallMetadata([string]$ManifestPath, [string]$WorkerReleaseDirectoryUrl) {
    $manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $ManifestPath | ConvertFrom-Json
    $manifest | Add-Member -NotePropertyName workerReleaseDirectoryUrl -NotePropertyValue $WorkerReleaseDirectoryUrl.TrimEnd('/') -Force
    $json = $manifest | ConvertTo-Json -Depth 20
    [IO.File]::WriteAllText($ManifestPath, "$json`n", [Text.UTF8Encoding]::new($false))
}

function Invoke-CandidatePreflight([string]$ApplicationDirectory, [string]$HomeDirectory, [string]$CurrentApplicationDirectory) {
    $controlModule = Join-Path $ApplicationDirectory "node_modules\@portable-devshell\control\dist\migration\Control.js"
    $script = @'
import { pathToFileURL } from "node:url";
const controlModule = process.argv[2];
const homeDirectory = process.env.PORTABLE_DEVSHELL_HOME?.trim() ? undefined : (process.argv[3] || undefined);
const currentApplicationDirectory = process.argv[4] || undefined;
const { preflightControlUpdate } = await import(pathToFileURL(controlModule).href);
const result = await preflightControlUpdate({ currentApplicationDirectory, environment: process.env, homeDirectory });
process.stdout.write(JSON.stringify(result));
'@
    $scriptPath = Join-Path ([IO.Path]::GetTempPath()) ("portable-devshell-preflight-" + [Guid]::NewGuid().ToString("N") + ".mjs")
    try {
        [IO.File]::WriteAllText($scriptPath, $script, [Text.UTF8Encoding]::new($false))
        $output = & node $scriptPath $controlModule $HomeDirectory $CurrentApplicationDirectory
        if ($LASTEXITCODE -ne 0) { throw "候选版本 compatibility preflight 失败。" }
        return ($output | ConvertFrom-Json)
    } finally {
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $scriptPath
    }
}

function Assert-CliStarts([string]$CliPath, [string]$FailureLabel, [bool]$CommandWrapper = $false) {
    $smokeRoot = Join-Path ([IO.Path]::GetTempPath()) ("portable-devshell-smoke-" + [Guid]::NewGuid().ToString("N"))
    $names = @("HOME", "USERPROFILE", "LOCALAPPDATA", "PORTABLE_DEVSHELL_HOME", "XDG_RUNTIME_DIR")
    $previous = @{}
    foreach ($name in $names) { $previous[$name] = [Environment]::GetEnvironmentVariable($name) }
    New-Item -ItemType Directory -Force -Path $smokeRoot | Out-Null
    try {
        $env:HOME = $smokeRoot
        $env:USERPROFILE = $smokeRoot
        $env:LOCALAPPDATA = Join-Path $smokeRoot "AppData\Local"
        $env:PORTABLE_DEVSHELL_HOME = Join-Path $smokeRoot ".devshell"
        $env:XDG_RUNTIME_DIR = Join-Path $smokeRoot "runtime"
        New-Item -ItemType Directory -Force -Path $env:LOCALAPPDATA, $env:XDG_RUNTIME_DIR | Out-Null
        $previousErrorActionPreference = $ErrorActionPreference
        try {
            $ErrorActionPreference = "Continue"
            $output = if ($CommandWrapper) { @(& $CliPath status 2>&1) } else { @(& node $CliPath status 2>&1) }
            $exitCode = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $previousErrorActionPreference
        }
        $text = $output -join [Environment]::NewLine
        if ($exitCode -ne 0 -or -not $text.Contains("control: stopped")) {
            throw "$FailureLabel：CLI 无法正常执行 status。`n$text"
        }
    } finally {
        foreach ($name in $names) { [Environment]::SetEnvironmentVariable($name, $previous[$name]) }
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $smokeRoot
    }
}

function Assert-Sha256([string]$File, [string]$ShaFile) {
    $expected = ((Get-Content -LiteralPath $ShaFile -TotalCount 1) -split '\s+')[0].Trim().ToLowerInvariant()
    if ($expected -notmatch '^[0-9a-f]{64}$') { throw "无效的 SHA-256 文件：$ShaFile" }
    $stream = [IO.File]::OpenRead($File)
    try {
        $sha256 = [Security.Cryptography.SHA256]::Create()
        try {
            $actual = ([BitConverter]::ToString($sha256.ComputeHash($stream))).Replace("-", "").ToLowerInvariant()
        } finally {
            $sha256.Dispose()
        }
    } finally {
        $stream.Dispose()
    }
    if ($actual -ne $expected) { throw "SHA-256 校验失败：$File" }
}

function Get-ApplicationBinRelativePath([string]$ApplicationDirectory, [string]$BinName) {
    $packageManifestPath = Join-Path $ApplicationDirectory "package.json"
    if (-not (Test-Path -LiteralPath $packageManifestPath -PathType Leaf)) {
        throw "应用包缺少 package.json：$packageManifestPath"
    }
    $packageManifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $packageManifestPath | ConvertFrom-Json
    $binProperty = $packageManifest.bin.PSObject.Properties[$BinName]
    $entry = if ($null -eq $binProperty) { "" } else { [string]$binProperty.Value }
    if ([string]::IsNullOrWhiteSpace($entry)) {
        throw "应用包未声明 bin.${BinName}：$packageManifestPath"
    }
    if ([IO.Path]::IsPathRooted($entry)) {
        throw "应用包 bin.${BinName} 必须是相对路径：$entry"
    }

    $root = [IO.Path]::GetFullPath($ApplicationDirectory).TrimEnd('\')
    $absolute = [IO.Path]::GetFullPath((Join-Path $root $entry))
    $rootPrefix = "$root\"
    if (-not $absolute.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "应用包 bin.${BinName} 逃逸 package 根目录：$entry"
    }
    return $absolute.Substring($rootPrefix.Length).Replace('\', '/')
}

function Get-ApplicationCliRelativePath([string]$ApplicationDirectory) {
    return Get-ApplicationBinRelativePath $ApplicationDirectory "devshell"
}

function Test-ControlProcessRunning([int]$ControlProcessId) {
    return $null -ne (Get-Process -Id $ControlProcessId -ErrorAction SilentlyContinue)
}

function Wait-ControlProcessExit([int]$ControlProcessId, [int]$TimeoutMilliseconds) {
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMilliseconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        if (-not (Test-ControlProcessRunning $ControlProcessId)) { return $true }
        Start-Sleep -Milliseconds 100
    }
    return -not (Test-ControlProcessRunning $ControlProcessId)
}

function Stop-InstalledControl([string]$CurrentCli, [string]$DevshellHome) {
    $pidFile = Join-Path $DevshellHome "control\control.pid"
    if (-not [string]::IsNullOrWhiteSpace($CurrentCli) -and (Test-Path -LiteralPath $CurrentCli -PathType Leaf)) {
        $previousErrorAction = $ErrorActionPreference
        try {
            $ErrorActionPreference = "Continue"
            & node $CurrentCli stop *> $null
            $stopExitCode = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $previousErrorAction
        }
        if ($stopExitCode -eq 0 -and -not (Test-Path -LiteralPath $pidFile)) { return }
        Write-Warning "当前 CLI 未能完整停止 control，尝试使用经过验证的 PID 恢复。"
    }

    if (-not (Test-Path -LiteralPath $pidFile)) { return }

    $pidSource = (Get-Content -Raw -LiteralPath $pidFile).Trim()
    $controlProcessId = 0
    if (-not [int]::TryParse($pidSource, [ref]$controlProcessId) -or $controlProcessId -le 0) {
        throw "control PID 文件无效：$pidFile"
    }

    if (-not (Test-ControlProcessRunning $controlProcessId)) {
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $pidFile
        return
    }

    $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $controlProcessId" -ErrorAction SilentlyContinue
    $commandLine = if ($null -eq $processInfo) { "" } else { [string]$processInfo.CommandLine }
    $normalized = $commandLine.Replace('\', '/')
    $daemonEntry = "/node_modules/@portable-devshell/control/dist/server/Daemon.js"
    if (-not $normalized.Contains($daemonEntry)) {
        throw "拒绝终止 PID ${controlProcessId}：PID 文件指向的进程不是可验证的 portable-devshell Control daemon。"
    }

    try {
        Stop-Process -Id $controlProcessId -ErrorAction Stop
    } catch {
        if (Test-ControlProcessRunning $controlProcessId) { throw }
    }
    if (-not (Wait-ControlProcessExit $controlProcessId 5000)) {
        try {
            Stop-Process -Id $controlProcessId -Force -ErrorAction Stop
        } catch {
            if (Test-ControlProcessRunning $controlProcessId) { throw }
        }
        if (-not (Wait-ControlProcessExit $controlProcessId 2000)) {
            throw "经过验证的 control PID $controlProcessId 无法终止。"
        }
    }
    Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $pidFile
}

function Get-InstalledRuntimeState([string]$CurrentCli) {
    $stopped = [PSCustomObject]@{ ControlRunning = $false; Pid = $null; Instances = @() }
    if ([string]::IsNullOrWhiteSpace($CurrentCli) -or -not (Test-Path -LiteralPath $CurrentCli -PathType Leaf)) {
        return $stopped
    }

    $previousErrorAction = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $statusOutput = (& node $CurrentCli status 2>&1 | Out-String)
        $statusExitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
    if ($statusExitCode -ne 0) {
        throw "无法读取安装前的 control 状态；为避免丢失运行实例，安装已取消。`n$statusOutput"
    }
    $runtimePid = $null
    if ($statusOutput -match '(?m)^pid:\s+([1-9][0-9]*)\s*$') {
        $runtimePid = [int]$Matches[1]
    }
    if ($statusOutput -notmatch '(?m)^control:\s+running\s*$') {
        return [PSCustomObject]@{ ControlRunning = $false; Pid = $runtimePid; Instances = @() }
    }

    $previousErrorAction = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $overviewOutput = (& node $CurrentCli overview 2>&1 | Out-String)
        $overviewExitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousErrorAction
    }
    if ($overviewExitCode -ne 0) {
        throw "无法捕获安装前正在运行的实例；安装已取消。`n$overviewOutput"
    }
    try {
        $overview = $overviewOutput | ConvertFrom-Json
    } catch {
        throw "安装前运行态格式无效；安装已取消。 $($_.Exception.Message)"
    }
    if ($null -eq $overview.PSObject.Properties["instances"] -or $null -eq $overview.instances) {
        throw "安装前运行态格式无效；安装已取消。overview 缺少 instances。"
    }

    $restorableStates = @("running", "starting", "stale")
    $instances = @(
        $overview.instances | Where-Object {
            $snapshot = $_.snapshot
            if ($null -eq $snapshot) { return $false }
            $hasReverse = $null -ne $snapshot.PSObject.Properties["reverse"]
            -not $hasReverse -and $restorableStates -contains [string]$snapshot.daemonState
        } | ForEach-Object { [string]$_.name }
    )
    return [PSCustomObject]@{ ControlRunning = $true; Pid = $runtimePid; Instances = $instances }
}

function Assert-RunningControlMatchesApplication([string]$ApplicationDirectory, $RuntimeState) {
    if (-not $RuntimeState.ControlRunning) { return }
    if ($null -eq $RuntimeState.Pid -or $RuntimeState.Pid -le 0) {
        throw "无法验证正在运行的 Control PID；安装在停机前取消。"
    }
    $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $($RuntimeState.Pid)" -ErrorAction SilentlyContinue
    if ($null -eq $processInfo) {
        throw "安装前 Control PID $($RuntimeState.Pid) 已不存在；安装在停机前取消。"
    }
    $commandLine = [string]$processInfo.CommandLine
    $root = [IO.Path]::GetFullPath($ApplicationDirectory).TrimEnd('\').Replace('\', '/')
    $normalized = $commandLine.Replace('\', '/')
    $daemonEntry = "$root/node_modules/@portable-devshell/control/dist/server/Daemon.js"
    if (-not $normalized.Contains($daemonEntry)) {
        throw "正在运行的 Control PID $($RuntimeState.Pid) 不属于当前激活的 application generation；安装在停机前取消。"
    }
}

function Resolve-StableWorkingDirectory([string]$FallbackPath) {
    if (-not [string]::IsNullOrWhiteSpace($homeDirectory) -and (Test-Path -LiteralPath $homeDirectory -PathType Container)) {
        return $homeDirectory
    }
    if (-not [string]::IsNullOrWhiteSpace($env:USERPROFILE) -and (Test-Path -LiteralPath $env:USERPROFILE -PathType Container)) {
        return $env:USERPROFILE
    }
    return [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($FallbackPath))
}

function Restore-InstalledControl([string]$Cli, $RuntimeState) {
    if (-not $RuntimeState.ControlRunning) { return }
    $resolvedCli = [IO.Path]::GetFullPath($Cli)
    $stableDirectory = Resolve-StableWorkingDirectory $resolvedCli
    $previousErrorAction = $ErrorActionPreference
    Push-Location -LiteralPath $stableDirectory
    try {
        $ErrorActionPreference = "Continue"
        & node $resolvedCli start *> $null
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousErrorAction
        Pop-Location
    }
    if ($exitCode -ne 0) {
        throw "新版本已安装，但无法恢复安装前运行的 control。"
    }
}

function Restore-InstalledInstances([string]$Cli, $RuntimeState) {
    if (-not $RuntimeState.ControlRunning) { return }
    $resolvedCli = [IO.Path]::GetFullPath($Cli)
    $stableDirectory = Resolve-StableWorkingDirectory $resolvedCli
    $failedInstances = @()
    $previousErrorAction = $ErrorActionPreference
    Push-Location -LiteralPath $stableDirectory
    try {
        $ErrorActionPreference = "Continue"
        foreach ($instance in $RuntimeState.Instances) {
            & node $resolvedCli instance start $instance *> $null
            if ($LASTEXITCODE -ne 0) {
                $failedInstances += [string]$instance
            }
        }
    } finally {
        $ErrorActionPreference = $previousErrorAction
        Pop-Location
    }
    if ($failedInstances.Count -gt 0) {
        throw "无法恢复以下实例：$($failedInstances -join ', ')"
    }
}

function Restore-InstalledRuntimeState([string]$Cli, $RuntimeState) {
    Restore-InstalledControl $Cli $RuntimeState
    Restore-InstalledInstances $Cli $RuntimeState
}

function Get-WorkerAssetName([string]$Target) {
    if ($Target.StartsWith("windows-")) { return "devshell-worker-$Target.exe" }
    return "devshell-worker-$Target"
}

function Prepare-Worker([string]$Target, [string]$Temporary, [string]$DevshellHome) {
    $asset = Get-WorkerAssetName $Target
    $source = Join-Path $Temporary $asset
    $sha = ((Get-Content -LiteralPath "$source.sha256" -TotalCount 1) -split '\s+')[0].Trim().ToLowerInvariant()
    $binaryName = if ($Target.StartsWith("windows-")) { "devshell-worker.exe" } else { "devshell-worker" }
    $workerDirectory = Join-Path $DevshellHome "workers\$Target\$sha"
    $workerBinDirectory = Join-Path $DevshellHome "bin"
    New-Item -ItemType Directory -Force -Path $workerDirectory, $workerBinDirectory | Out-Null
    $workerBinary = Join-Path $workerDirectory $binaryName
    if (-not (Test-Path -LiteralPath $workerBinary -PathType Leaf)) {
        Copy-Item -Force -LiteralPath $source -Destination $workerBinary
    }
    Assert-Sha256 $workerBinary "$source.sha256"
    Set-Content -NoNewline -Encoding ASCII -LiteralPath (Join-Path $workerDirectory "$binaryName.sha256") -Value "$sha`n"
    Copy-Item -Force -LiteralPath $source -Destination (Join-Path $workerBinDirectory "$asset.install-$PID")
}

function Activate-Worker([string]$Target, [string]$DevshellHome) {
    $asset = Get-WorkerAssetName $Target
    $workerBinDirectory = Join-Path $DevshellHome "bin"
    $active = Join-Path $workerBinDirectory $asset
    $prepared = Join-Path $workerBinDirectory "$asset.install-$PID"
    Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $active
    Move-Item -LiteralPath $prepared -Destination $active
}

function Restore-WorkerAliases([string[]]$Targets, [string]$DevshellHome, [string]$BackupDirectory) {
    $workerBinDirectory = Join-Path $DevshellHome "bin"
    $failures = @()
    foreach ($target in $Targets) {
        $asset = Get-WorkerAssetName $target
        $path = Join-Path $workerBinDirectory $asset
        try {
            Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $path
            $backup = Join-Path $BackupDirectory $asset
            if (Test-Path -LiteralPath $backup) {
                Copy-Item -Force -LiteralPath $backup -Destination $path
            }
        } catch {
            $failures += $_
        }
    }
    $defaultPath = Join-Path $workerBinDirectory "devshell-worker.exe"
    try {
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $defaultPath
        $defaultBackup = Join-Path $BackupDirectory "devshell-worker.exe"
        if (Test-Path -LiteralPath $defaultBackup) {
            Copy-Item -Force -LiteralPath $defaultBackup -Destination $defaultPath
        }
    } catch {
        $failures += $_
    }
    if ($failures.Count -gt 0) {
        throw "Worker alias rollback failed; backup was preserved at $BackupDirectory"
    }
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $BackupDirectory
}

function Assert-SafePersistentRoot([string]$Path, [string]$HomeDirectory, [string]$Label) {
    if ([string]::IsNullOrWhiteSpace($Path)) {
        throw "Unsafe $Label."
    }
    $normalized = [IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
    $root = [IO.Path]::GetPathRoot($normalized).TrimEnd('\', '/')
    $normalizedHome = if (-not [string]::IsNullOrWhiteSpace($HomeDirectory)) {
        [IO.Path]::GetFullPath($HomeDirectory).TrimEnd('\', '/')
    } else {
        ""
    }
    if ([string]::IsNullOrWhiteSpace($normalized) -or $normalized.Equals($root, [StringComparison]::OrdinalIgnoreCase) -or (-not [string]::IsNullOrWhiteSpace($normalizedHome) -and $normalized.Equals($normalizedHome, [StringComparison]::OrdinalIgnoreCase))) {
        throw "Unsafe $Label."
    }
}

function Backup-PersistentState([string]$DevshellHome, [string]$ExtensionDataDirectory, [string]$BackupDirectory, [string]$HomeDirectory) {
    Assert-SafePersistentRoot $DevshellHome $HomeDirectory "persistent state root"
    Assert-SafePersistentRoot $ExtensionDataDirectory $HomeDirectory "Extension data directory"
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $BackupDirectory
    New-Item -ItemType Directory -Force -Path $BackupDirectory | Out-Null
    try {
        if (Test-Path -LiteralPath $DevshellHome -PathType Container) {
            Copy-Item -Recurse -Force -LiteralPath $DevshellHome -Destination (Join-Path $BackupDirectory "devshell")
            Set-Content -NoNewline -Encoding ASCII -LiteralPath (Join-Path $BackupDirectory "had-devshell") -Value ""
        }
        if (Test-Path -LiteralPath $ExtensionDataDirectory -PathType Container) {
            Copy-Item -Recurse -Force -LiteralPath $ExtensionDataDirectory -Destination (Join-Path $BackupDirectory "extension-data")
            Set-Content -NoNewline -Encoding ASCII -LiteralPath (Join-Path $BackupDirectory "had-extension-data") -Value ""
        }
    } catch {
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $BackupDirectory
        throw
    }
}

function Remove-DirectoryFailClosed([string]$Path, [string]$Label) {
    if (Test-Path -LiteralPath $Path) {
        Remove-Item -Recurse -Force -ErrorAction Stop -LiteralPath $Path
    }
    if (Test-Path -LiteralPath $Path) {
        throw "Failed to remove $Label at $Path before restoring snapshot."
    }
}

function Restore-PersistentState([string]$DevshellHome, [string]$ExtensionDataDirectory, [string]$BackupDirectory, [bool]$BackupReady, [string]$HomeDirectory) {
    if (-not $BackupReady) {
        throw "No complete persistent state snapshot; cannot restore."
    }
    Assert-SafePersistentRoot $DevshellHome $HomeDirectory "persistent state root"
    Assert-SafePersistentRoot $ExtensionDataDirectory $HomeDirectory "Extension data directory"
    Remove-DirectoryFailClosed $DevshellHome "persistent state root"
    if (Test-Path -LiteralPath (Join-Path $BackupDirectory "had-devshell") -PathType Leaf) {
        Copy-Item -Recurse -Force -LiteralPath (Join-Path $BackupDirectory "devshell") -Destination $DevshellHome
    }
    Remove-DirectoryFailClosed $ExtensionDataDirectory "Extension data directory"
    if (Test-Path -LiteralPath (Join-Path $BackupDirectory "had-extension-data") -PathType Leaf) {
        $extensionParent = Split-Path -Parent $ExtensionDataDirectory
        if (-not [string]::IsNullOrWhiteSpace($extensionParent)) {
            New-Item -ItemType Directory -Force -Path $extensionParent | Out-Null
        }
        Copy-Item -Recurse -Force -LiteralPath (Join-Path $BackupDirectory "extension-data") -Destination $ExtensionDataDirectory
    }
}

function Backup-WorkerAliases([string[]]$Targets, [string]$DevshellHome, [string]$BackupDirectory) {
    $workerBinDirectory = Join-Path $DevshellHome "bin"
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $BackupDirectory
    New-Item -ItemType Directory -Force -Path $BackupDirectory | Out-Null
    try {
        foreach ($target in $Targets) {
            $asset = Get-WorkerAssetName $target
            $path = Join-Path $workerBinDirectory $asset
            if (Test-Path -LiteralPath $path) {
                Copy-Item -Force -LiteralPath $path -Destination (Join-Path $BackupDirectory $asset)
            }
        }
        $defaultPath = Join-Path $workerBinDirectory "devshell-worker.exe"
        if (Test-Path -LiteralPath $defaultPath) {
            Copy-Item -Force -LiteralPath $defaultPath -Destination (Join-Path $BackupDirectory "devshell-worker.exe")
        }
    } catch {
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $BackupDirectory
        throw
    }
}

Write-InstallStep "检查安装环境"
if ($null -eq (Get-Command node -ErrorAction SilentlyContinue)) { throw "缺少必需命令：node" }
$nodeVersion = & node -p "Number(process.versions.node.split('.')[0])"
if ($LASTEXITCODE -ne 0 -or [int]$nodeVersion -lt 24) {
    throw "portable-devshell 需要 Node.js 24 或更高版本。"
}

$architecture = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
$hostTarget = switch ($architecture) {
    "X64" { "windows-x64" }
    "Arm64" { "windows-arm64" }
    default { throw "不支持的 Windows CPU 架构：$architecture" }
}

$homeDirectory = Get-EnvironmentValue "USERPROFILE" ([Environment]::GetFolderPath("UserProfile"))
if ([string]::IsNullOrWhiteSpace($homeDirectory)) {
    throw "无法确定当前用户目录；请设置 USERPROFILE。"
}
$localAppDataFallback = [Environment]::GetFolderPath("LocalApplicationData")
if ([string]::IsNullOrWhiteSpace($localAppDataFallback)) {
    $localAppDataFallback = Join-Path $homeDirectory "AppData\Local"
}
$localAppData = Get-EnvironmentValue "LOCALAPPDATA" $localAppDataFallback
if ([string]::IsNullOrWhiteSpace($localAppData)) {
    throw "无法确定本地应用数据目录；请设置 LOCALAPPDATA。"
}
$installRoot = Get-EnvironmentValue "PORTABLE_DEVSHELL_INSTALL_ROOT" (Join-Path $localAppData "portable-devshell")
$binDirectory = Get-EnvironmentValue "PORTABLE_DEVSHELL_BIN_DIR" (Join-Path $homeDirectory ".local\bin")
$devshellHome = Get-EnvironmentValue "PORTABLE_DEVSHELL_HOME" (Join-Path $homeDirectory ".devshell")
$targets = @($hostTarget)
$releaseBase = Get-ReleaseBase
$temporary = Join-Path ([IO.Path]::GetTempPath()) ("portable-devshell-install-" + [Guid]::NewGuid().ToString("N"))
Write-InstallDetail "Node.js $(& node --version)"
Write-InstallDetail "宿主平台 $hostTarget"
Write-InstallDetail "预装 Worker：$($targets -join ', ')"
Write-InstallDetail "其他平台将在首次连接时按需下载"

New-Item -ItemType Directory -Force -Path $temporary | Out-Null
$preparedCurrentDirectory = ""
$preparedWorkerAliases = @()
$preparedDefaultWorker = ""
try {
    $appAsset = "portable-devshell-app-$hostTarget.tar.gz"
    Write-InstallStep "下载应用包（$hostTarget）"
    $appArchive = Join-Path $temporary $appAsset
    $appSha = "$appArchive.sha256"
    Download-File "$releaseBase/$appAsset" $appArchive
    Download-File "$releaseBase/$appAsset.sha256" $appSha
    Assert-Sha256 $appArchive $appSha
    Write-InstallDetail "应用包 SHA-256 校验通过"

    Write-InstallStep "下载预装 Worker（$($targets.Count) 个）"
    foreach ($target in $targets) {
        $asset = Get-WorkerAssetName $target
        $destination = Join-Path $temporary $asset
        Download-File "$releaseBase/$asset" $destination
        Download-File "$releaseBase/$asset.sha256" "$destination.sha256"
        Assert-Sha256 $destination "$destination.sha256"
        Write-InstallDetail "$target 校验通过"
    }

    Write-InstallStep "验证应用包并准备安装"
    $appDirectory = Join-Path $temporary "app"
    New-Item -ItemType Directory -Force -Path $appDirectory | Out-Null
    Expand-ApplicationArchive $appArchive $appDirectory
    $manifestPath = Join-Path $appDirectory "portable-devshell-install.json"
    if (-not (Test-Path -LiteralPath $manifestPath)) { throw "发布包缺少 portable-devshell-install.json。" }
    $manifest = Get-Content -Raw -Encoding UTF8 -LiteralPath $manifestPath | ConvertFrom-Json
    $version = [string]$manifest.version
    if ([string]::IsNullOrWhiteSpace($version)) { throw "应用包版本无效。" }
    $candidatePreflight = ($manifest.PSObject.Properties.Name -contains "updatePreflight") -and [bool]$manifest.updatePreflight
    $explicitReleaseBase = [Environment]::GetEnvironmentVariable("PORTABLE_DEVSHELL_RELEASE_BASE_URL")
    $workerReleaseDirectory = if (-not [string]::IsNullOrWhiteSpace($explicitReleaseBase)) {
        $releaseBase
    } else {
        $repository = Get-EnvironmentValue "PORTABLE_DEVSHELL_RELEASE_REPOSITORY" "Aromatic05/portable-devshell"
        "https://github.com/$repository/releases/download/v$version"
    }
    Set-InstallMetadata $manifestPath $workerReleaseDirectory

    $versionsDirectory = Join-Path $installRoot "versions"
    $versionDirectory = Join-Path $versionsDirectory $version
    $stagingDirectory = Join-Path $installRoot ".staging-$version-$PID"
    $backupDirectory = Join-Path $installRoot ".backup-$version-$PID"
    $currentDirectory = Join-Path $installRoot "current"
    $currentBackupDirectory = Join-Path $installRoot ".current-backup-$PID"
    $preparedCurrentDirectory = Join-Path $installRoot ".prepared-current-$version-$PID"
    $workerBackupDirectory = Join-Path $installRoot ".worker-activation-backup-$PID"
    $persistentBackupDirectory = Join-Path $installRoot ".persistent-backup-$version-$PID"
    $extensionDataDirectory = Join-Path $localAppData "portable-devshell\extension-data"
    $commandPath = Join-Path $binDirectory "devshell.cmd"
    $previousVersionPresent = Test-Path -LiteralPath $versionDirectory
    $previousCurrentPresent = Test-Path -LiteralPath $currentDirectory
    New-Item -ItemType Directory -Force -Path $installRoot, $versionsDirectory, $binDirectory, $devshellHome | Out-Null
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $stagingDirectory, $backupDirectory, $currentBackupDirectory, $workerBackupDirectory, $persistentBackupDirectory, $preparedCurrentDirectory
    Copy-Item -Recurse -Force -LiteralPath $appDirectory -Destination $stagingDirectory
    $cliRelativePath = Get-ApplicationCliRelativePath $stagingDirectory
    $stagingCli = Join-Path $stagingDirectory $cliRelativePath
    if (-not (Test-Path -LiteralPath $stagingCli -PathType Leaf)) {
        throw "应用包声明的 CLI 不存在：$stagingCli"
    }
    Assert-CliStarts $stagingCli "安装前验证失败"
    Write-InstallDetail "CLI 入口和运行时依赖验证通过"
    $migrationRequired = $false
    if ($candidatePreflight) {
        $currentApplicationDirectory = if (Test-Path -LiteralPath (Join-Path $currentDirectory "package.json") -PathType Leaf) {
            (Resolve-Path -LiteralPath $currentDirectory).Path
        } else {
            ""
        }
        $preflight = Invoke-CandidatePreflight $stagingDirectory $homeDirectory $currentApplicationDirectory
        $migrationRequired = [bool]$preflight.migration.required
        Write-InstallDetail "Compatibility preflight 通过：检查 Extension generation $($preflight.extensions.checkedGenerations) 个"
        if ($migrationRequired) { Write-InstallDetail "候选版本需要 persistent migration" }
        if (-not [bool]$preflight.rollback.feasible) { Write-InstallDetail "Compatibility preflight：升级前需要创建状态快照以支持回滚" }
    }

    # All application and Worker bytes are copied while the old Control is still serving.
    Copy-Item -Recurse -Force -LiteralPath $stagingDirectory -Destination $preparedCurrentDirectory
    foreach ($target in $targets) {
        Write-InstallDetail "预安装 $target Worker"
        $preparedWorkerAliases += Join-Path $devshellHome "bin\$(Get-WorkerAssetName $target).install-$PID"
        Prepare-Worker $target $temporary $devshellHome
    }
    $preparedDefaultWorker = Join-Path $devshellHome "bin\devshell-worker.exe.install-$PID"
    Copy-Item -Force -LiteralPath (Join-Path $temporary (Get-WorkerAssetName $hostTarget)) -Destination $preparedDefaultWorker

    Write-InstallStep "停止旧版本并切换安装"
    $currentCli = ""
    $activatedApplicationDirectory = ""
    if (Test-Path -LiteralPath (Join-Path $currentDirectory "package.json") -PathType Leaf) {
        $currentCliRelativePath = Get-ApplicationCliRelativePath $currentDirectory
        $currentCli = (Resolve-Path -LiteralPath (Join-Path $currentDirectory $currentCliRelativePath)).Path
        $activatedApplicationDirectory = (Resolve-Path -LiteralPath $currentDirectory).Path
    }
    $runtimeState = Get-InstalledRuntimeState $currentCli
    if ($null -eq $runtimeState.Pid) {
        $pidFile = Join-Path $devshellHome "control\control.pid"
        if (Test-Path -LiteralPath $pidFile -PathType Leaf) {
            $pidValue = 0
            $pidSource = (Get-Content -Raw -LiteralPath $pidFile).Trim()
            if (-not [int]::TryParse($pidSource, [ref]$pidValue) -or $pidValue -le 0) {
                throw "control PID 文件无效：$pidFile"
            }
            $runtimeState.Pid = $pidValue
        }
    }
    if ($runtimeState.ControlRunning) {
        if ([string]::IsNullOrWhiteSpace($activatedApplicationDirectory)) {
            throw "无法验证正在运行 Control 的激活 application generation；安装在停机前取消。"
        }
        Assert-RunningControlMatchesApplication $activatedApplicationDirectory $runtimeState
    } elseif ($null -ne $runtimeState.Pid -and (Test-ControlProcessRunning $runtimeState.Pid)) {
        throw "Control PID $($runtimeState.Pid) 仍在运行但 RPC 不可用；安装在停机前取消。"
    }
    $previousCommandPresent = Test-Path -LiteralPath $commandPath -PathType Leaf
    $previousCommandBytes = $null
    if ($previousCommandPresent) { $previousCommandBytes = [IO.File]::ReadAllBytes($commandPath) }
    Backup-WorkerAliases $targets $devshellHome $workerBackupDirectory
    $runtimeWasStopped = [bool]$runtimeState.ControlRunning
    $candidateControlRestoreAttempted = $false
    $persistentBackupReady = $false
    $persistentStateMutated = $false
    $rollbackBlocked = $false
    $activated = $false
    try {
        Stop-InstalledControl $currentCli $devshellHome
        if (-not [string]::IsNullOrWhiteSpace($currentCli) -or $migrationRequired) {
            # New Extension generations can update their Host Databases on startup
            # even when the Control/Audit schema is already current.
            Write-InstallDetail "生成旧持久状态快照，用于候选扩展迁移或启动失败后的完整回滚"
            Backup-PersistentState $devshellHome $extensionDataDirectory $persistentBackupDirectory $homeDirectory
            $persistentBackupReady = $true
        }
        foreach ($target in $targets) {
            Write-InstallDetail "激活 $target Worker"
            Activate-Worker $target $devshellHome
        }
        $defaultWorker = Join-Path $devshellHome "bin\devshell-worker.exe"
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $defaultWorker
        Move-Item -LiteralPath $preparedDefaultWorker -Destination $defaultWorker

        if (Test-Path -LiteralPath $versionDirectory) { Move-Item -Force $versionDirectory $backupDirectory }
        if (Test-Path -LiteralPath $currentDirectory) { Move-Item -Force $currentDirectory $currentBackupDirectory }
        Move-Item -Force $stagingDirectory $versionDirectory
        Move-Item -LiteralPath $preparedCurrentDirectory -Destination $currentDirectory
        $cliPath = Join-Path $currentDirectory $cliRelativePath
        # binDirectory and currentDirectory are independently configurable, and
        # cliRelativePath may itself contain Unicode. %~dp0 cannot supply those
        # path components. Keep batch source ASCII; decode the path only in Node
        # and launch the real CLI with its normal argv, cwd, stdio and exit code.
        $encodedCliPath = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($cliPath))
        $launcher = "const r=require('node:child_process').spawnSync(process.execPath,[Buffer.from('$encodedCliPath','base64').toString('utf8'),...process.argv.slice(1)],{stdio:'inherit'});if(r.error)throw r.error;process.exit(r.status===null?1:r.status)"
        [IO.File]::WriteAllText($commandPath, "@echo off`r`nsetlocal DisableDelayedExpansion`r`nnode -e `"$launcher`" -- %*`r`n", [Text.Encoding]::ASCII)

        Write-InstallStep "验证安装结果"
        Assert-CliStarts $commandPath "安装结果验证失败" $true
        if ($migrationRequired) {
            Write-InstallDetail "执行候选版本 persistent migration"
            # Separate durable domains may commit before the child fails or is killed;
            # arm snapshot restoration before launching the migration child.
            $persistentStateMutated = $true
            & node $cliPath migrate | Out-Null
            if ($LASTEXITCODE -ne 0) {
                throw "候选版本 migration 失败，正在恢复原安装。migration 子进程退出码：$LASTEXITCODE"
            }
            Write-InstallDetail "Persistent migration 已完成；旧数据快照保留至 Control/Instance 验收结束"
        }
        if ($persistentBackupReady) {
            # The candidate may now mutate Extension state without an explicit
            # central schema migration. Treat those writes as requiring data rollback.
            $persistentStateMutated = $true
        }
        $candidateControlRestoreAttempted = [bool]$runtimeState.ControlRunning
        Restore-InstalledControl $cliPath $runtimeState
        Write-InstallDetail "已安装命令可以正常启动"
        Restore-InstalledInstances $cliPath $runtimeState
        $activated = $true
        $runtimeWasStopped = $false
    } finally {
        if (-not $activated) {
            if ($persistentStateMutated -and -not $persistentBackupReady) {
                $rollbackBlocked = $true
                throw "候选版本可能已访问持久状态且没有一致快照；禁止自动降级。恢复材料已保留在 $installRoot。"
            }
            if (-not $rollbackBlocked -and $candidateControlRestoreAttempted) {
                try {
                    Stop-InstalledControl $cliPath $devshellHome
                } catch {
                    $rollbackBlocked = $true
                    if (Test-Path -LiteralPath $persistentBackupDirectory) {
                        Write-Warning "持久状态快照已保留：$persistentBackupDirectory"
                    }
                    throw "候选 Control 无法安全停止；为避免让运行进程与磁盘 generation 不一致，拒绝自动回滚。持久状态快照已保留：$persistentBackupDirectory。 $($_.Exception.Message)"
                }
            }
            if (-not $rollbackBlocked) {
                try {
                    if (Test-Path -LiteralPath $currentBackupDirectory) {
                        Remove-DirectoryFailClosed $currentDirectory "current application directory"
                        Move-Item -Force $currentBackupDirectory $currentDirectory
                    } elseif (-not $previousCurrentPresent) {
                        Remove-DirectoryFailClosed $currentDirectory "current application directory"
                    }
                    if (Test-Path -LiteralPath $backupDirectory) {
                        Remove-DirectoryFailClosed $versionDirectory "version application directory"
                        Move-Item -Force $backupDirectory $versionDirectory
                    } elseif (-not $previousVersionPresent) {
                        Remove-DirectoryFailClosed $versionDirectory "version application directory"
                    }
                    if (-not $previousCommandPresent) {
                        Remove-Item -Force -ErrorAction SilentlyContinue $commandPath
                    } else {
                        [IO.File]::WriteAllBytes($commandPath, $previousCommandBytes)
                    }
                    if ($persistentStateMutated) {
                        Restore-PersistentState $devshellHome $extensionDataDirectory $persistentBackupDirectory $persistentBackupReady $homeDirectory
                        Write-InstallDetail "持久化数据、数据库 Schema 已恢复为旧版本"
                    }
                    Restore-WorkerAliases $targets $devshellHome $workerBackupDirectory
                } catch {
                    $rollbackBlocked = $true
                    if (Test-Path -LiteralPath $persistentBackupDirectory) {
                        Write-Warning "持久状态快照已保留：$persistentBackupDirectory"
                    }
                    throw "安装或持久状态回滚未完整完成；快照已保留在 $persistentBackupDirectory。 $($_.Exception.Message)"
                }
            }
            if (-not $rollbackBlocked -and $runtimeWasStopped) {
                Restore-InstalledRuntimeState $currentCli $runtimeState
                $runtimeWasStopped = $false
            }
        }
        if (-not $rollbackBlocked) {
            Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $persistentBackupDirectory
        }
    }
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $backupDirectory, $currentBackupDirectory, $workerBackupDirectory, $persistentBackupDirectory
    if ($runtimeState.ControlRunning) {
        Write-InstallDetail "已恢复 Control 和 $($runtimeState.Instances.Count) 个安装前运行的实例"
    }

    Write-Host ""
    Write-Host "已安装 portable-devshell $version。"
    Write-Host "命令：$commandPath"
    Write-Host "已预装 Worker：$($targets -join ', ')"
    Write-Host "其他 Worker：首次连接对应平台时按需下载并校验"
    Write-Host "下一步："
    if (-not $runtimeState.ControlRunning) {
        Write-Host "  $commandPath start"
    }
    Write-Host "  $commandPath tui"
    if (-not (($env:PATH -split ';') -contains $binDirectory)) {
        Write-Host "PATH 尚未包含 $binDirectory，请将它加入用户 PATH 后重新打开终端。"
    }
} finally {
    if ($preparedCurrentDirectory) {
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue -LiteralPath $preparedCurrentDirectory
    }
    foreach ($preparedAlias in $preparedWorkerAliases) {
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $preparedAlias
    }
    if ($preparedDefaultWorker) {
        Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $preparedDefaultWorker
    }
    Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $temporary
}
