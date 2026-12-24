import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createRequire } from "node:module";
import {
    chmod,
    lstat,
    mkdir,
    open,
    readFile,
    readdir,
    readlink,
    realpath,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { basename, resolve } from "node:path";
import test from "node:test";
import { pipeline } from "node:stream/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createGzip, gunzipSync, gzipSync } from "node:zlib";
import { createTestTempDirectory } from "../test/TestTempDirectory.mjs";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const { pack } = createRequire(new URL("../packages/core/package.json", import.meta.url))(
    "tar-stream",
);
const allTargets = [
    "linux-x64",
    "linux-arm64",
    "darwin-x64",
    "darwin-arm64",
    "windows-x64",
    "windows-arm64",
];
const ps1Path = resolve(repositoryRoot, "scripts", "install-release.ps1");
const shPath = resolve(repositoryRoot, "scripts", "install-release.sh");
const readScript = (filePath) => readFile(filePath, "utf8");
const hostTarget = () =>
    `${process.platform === "win32" ? "windows" : process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
const preinstalledTargets = () => [hostTarget()];
const applicationAssetName = () => `portable-devshell-app-${hostTarget()}.tar.gz`;
const workerAssetName = (target = hostTarget()) =>
    target.startsWith("windows-") ? `devshell-worker-${target}.exe` : `devshell-worker-${target}`;
const readLines = async (path) => (await readFile(path, "utf8")).trim().split(/\r?\n/u);
const readInstalledVersion = async (installRoot) =>
    JSON.parse(await readFile(resolve(installRoot, "current", "package.json"), "utf8")).version;
const countEntries = async (dir, prefix) =>
    (await readdir(dir)).filter((name) => name.startsWith(prefix)).length;
const formatOutput = (result) =>
    `${result.error?.stack ?? ""}\n${result.stdout ?? ""}${result.stderr ?? ""}`;

// Model an external terminal without changing the installer ownership guard.
function externalTerminalEnv() {
    const env = { ...process.env };
    delete env.DEVSHELL_WORKER_TOOL;
    delete env.DEVSHELL_MODEL_CTX_ID;
    delete env.DEVSHELL_MODEL_PARENT_CALL_ID;
    return env;
}

function run(command, args) {
    const result = spawnSync(command, args, { encoding: "utf8" });
    assert.equal(result.status, 0, formatOutput(result));
}

async function writeChecksum(path) {
    const sha256 = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
    await writeFile(`${path}.sha256`, `${sha256}  ${basename(path)}\n`, "utf8");
}

async function writeTarStream(archive, feed) {
    const output = pack();
    const writing = pipeline(output, createGzip(), createWriteStream(archive));
    writing.catch(() => {});
    const addEntry = (header, data) =>
        new Promise((ok, fail) =>
            output.entry(header, data, (error) => (error ? fail(error) : ok())),
        );
    try {
        await feed(addEntry);
        output.finalize();
        await writing;
    } catch (error) {
        output.destroy(error);
        await writing.catch(() => {});
        throw error;
    }
}

// Use the workspace's JS tar writer: Windows tar.exe can crash on Unicode names.
async function writeApplicationFixtureArchive(archive, directory) {
    await writeTarStream(archive, async (addEntry) => {
        async function append(relative = ".") {
            const path = resolve(directory, relative);
            const metadata = await lstat(path);
            assert.ok(metadata.isDirectory() || metadata.isFile());
            const data = metadata.isFile() ? await readFile(path) : undefined;
            await addEntry(
                {
                    name: relative,
                    type: metadata.isDirectory() ? "directory" : "file",
                    mode: metadata.mode & 0o777,
                    size: data?.length ?? 0,
                },
                data,
            );
            if (metadata.isDirectory()) {
                for (const name of (await readdir(path)).sort())
                    await append(`${relative}/${name}`);
            }
        }
        await append();
    });
}

async function writeTarEntries(archive, entries) {
    await writeTarStream(archive, async (addEntry) => {
        for (const { data = Buffer.alloc(0), ...header } of entries) {
            await addEntry({ ...header, size: data.length }, data);
        }
    });
}

async function packFixture(app, release, { jsTar = false } = {}) {
    const archive = resolve(release, applicationAssetName());
    if (jsTar) await writeApplicationFixtureArchive(archive, app);
    else run(process.platform === "win32" ? "tar.exe" : "tar", ["-czf", archive, "-C", app, "."]);
    await writeChecksum(archive);
}

async function writeFakeWorkers(release, contentFor = (target) => `fake worker ${target}\n`) {
    for (const target of preinstalledTargets()) {
        const worker = resolve(release, workerAssetName(target));
        await writeFile(worker, contentFor(target), "utf8");
        await writeChecksum(worker);
    }
}

async function writePackageManifests(
    app,
    { bin = "./custom/devshell-entry.js", updatePreflight, version },
) {
    await writeFile(
        resolve(app, "package.json"),
        `${JSON.stringify(
            {
                name: "portable-devshell",
                version,
                private: true,
                type: "module",
                bin: { devshell: bin },
                engines: { node: ">=24" },
            },
            null,
            2,
        )}\n`,
        "utf8",
    );
    await writeFile(
        resolve(app, "portable-devshell-install.json"),
        `${JSON.stringify(
            {
                minimumNodeMajor: 24,
                ...(updatePreflight === undefined ? {} : { updatePreflight }),
                version,
            },
            null,
            2,
        )}\n`,
        "utf8",
    );
}

async function writePreflightStub(app, body) {
    const control = resolve(app, "node_modules", "@portable-devshell", "control");
    await mkdir(resolve(control, "dist", "migration"), { recursive: true });
    await writeFile(resolve(control, "package.json"), '{"type":"module"}\n', "utf8");
    await writeFile(resolve(control, "dist", "migration", "Control.js"), body, "utf8");
}

async function withWorkspace(prefix, fn, options = {}) {
    const root = await createTestTempDirectory(prefix);
    const unicode = options.unicode === true;
    const windows = options.windows === true;
    const release = resolve(root, "release");
    const app = resolve(root, "app");
    const home = resolve(root, unicode ? "用户 空间" : "home");
    const installRoot = resolve(root, unicode ? "安装 目录" : "installed");
    const binDirectory =
        options.binUnderHome || unicode
            ? resolve(home, unicode ? "命令 目录" : "bin")
            : resolve(root, "bin");
    const devshellHome = resolve(
        root,
        options.devshellHomeName ?? (unicode ? "状态 空间" : "devshell-home"),
    );
    const localAppData = resolve(root, "local-app-data");
    const extensionData = resolve(
        windows ? localAppData : resolve(root, "data"),
        "portable-devshell",
        "extension-data",
    );
    const runtimeLog = resolve(root, "runtime.log");
    const environment = {
        ...externalTerminalEnv(),
        HOME: home,
        XDG_DATA_HOME: resolve(root, "data"),
        PORTABLE_DEVSHELL_RELEASE_BASE_URL: pathToFileURL(release).href.replace(/\/$/u, ""),
        PORTABLE_DEVSHELL_INSTALL_ROOT: installRoot,
        PORTABLE_DEVSHELL_BIN_DIR: binDirectory,
        PORTABLE_DEVSHELL_HOME: devshellHome,
        ...(windows ? { USERPROFILE: home, LOCALAPPDATA: localAppData } : {}),
        ...options.extraEnv,
    };
    const cleanupTasks = [];
    const trackChild = (child) => {
        if (child) cleanupTasks.push(() => child.exitCode === null && child.kill("SIGKILL"));
        return child;
    };
    try {
        return await fn({
            app,
            binDirectory,
            devshellHome,
            environment,
            extensionData,
            home,
            installRoot,
            localAppData,
            release,
            root,
            runtimeLog,
            trackChild,
        });
    } finally {
        for (const task of cleanupTasks) {
            try {
                task();
            } catch {
                /* Process may have already exited. */
            }
        }
        await rm(root, { force: true, recursive: true });
    }
}

function runInstallerRaw(environment, windows, cwd = repositoryRoot) {
    const executable = windows ? "powershell.exe" : "sh";
    const args = windows
        ? ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps1Path]
        : [shPath];
    return spawnSync(executable, args, {
        cwd,
        encoding: "utf8",
        env: environment,
        timeout: 30_000,
    });
}

function runInstaller(environment, windows = false, cwd = repositoryRoot) {
    const result = runInstallerRaw(environment, windows, cwd);
    assert.equal(result.status, 0, formatOutput(result));
    return result;
}

async function windowsArchiveExtractor(source) {
    source = (source ?? (await readScript(ps1Path))).replaceAll("\r\n", "\n");
    const match = source.match(
        /function Expand-ApplicationArchive\([^]*?\n\}\n(?=\nfunction Set-InstallMetadata)/u,
    );
    assert.ok(match, "installer extraction function must remain directly testable");
    const payload = match[0].match(/ {4}\$script = @'\r?\n([^]*?)\r?\n'@/u);
    assert.ok(payload);
    return { functionSource: match[0], payload: payload[1] };
}

async function runWindowsArchiveExtraction(root, archive, destination, source) {
    const { functionSource } = await windowsArchiveExtractor(source);
    const script = resolve(root, "extract.ps1");
    await writeFile(
        script,
        `\ufeffparam([string]$Archive, [string]$Destination)\n$ErrorActionPreference = "Stop"\n${functionSource}\nExpand-ApplicationArchive $Archive $Destination\n`,
    );
    run("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        script,
        archive,
        destination,
    ]);
}

async function runArchivePayload(root, archive, destination, source) {
    const { payload } = await windowsArchiveExtractor(source);
    const script = resolve(root, "extract.mjs");
    await writeFile(script, payload);
    return spawnSync(process.execPath, [script, archive, destination], {
        encoding: "utf8",
        timeout: 30_000,
    });
}

function updateTarChecksum(header) {
    header.fill(32, 148, 156);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
}

async function startFakeControl(applicationDirectory, devshellHome) {
    const daemon = resolve(
        applicationDirectory,
        "node_modules",
        "@portable-devshell",
        "control",
        "dist",
        "server",
        "Daemon.js",
    );
    await mkdir(resolve(daemon, ".."), { recursive: true });
    await mkdir(resolve(devshellHome, "control"), { recursive: true });
    await writeFile(daemon, "setInterval(() => {}, 1000);\n", "utf8");
    const child = spawn(process.execPath, [daemon], { stdio: "ignore" });
    await writeFile(resolve(devshellHome, "control", "control.pid"), `${child.pid}\n`, "utf8");
    return child;
}

async function waitForFixtureFile(path) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
        try {
            await readFile(path);
            return;
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    }
    throw new Error(`fixture did not become ready: ${path}`);
}

async function assertInstalledLayout({
    applicationVersion,
    binDirectory,
    devshellHome,
    installRoot,
}) {
    const current = resolve(installRoot, "current");
    assert.equal(await readlink(current), `versions/${applicationVersion}`);
    const command = resolve(binDirectory, "devshell");
    assert.equal((await lstat(command)).isSymbolicLink(), true);
    assert.equal(await readlink(command), resolve(current, "custom", "devshell-entry.js"));
    const result = spawnSync(command, ["status"], { encoding: "utf8" });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    const installedManifest = JSON.parse(await readFile(resolve(current, "package.json"), "utf8"));
    assert.equal(installedManifest.bin.devshell, "./custom/devshell-entry.js");
    assert.equal(installedManifest.bin.pi, undefined);
    assert.equal(installedManifest.version, applicationVersion);
    for (const target of preinstalledTargets()) {
        assert.equal(
            (await lstat(resolve(devshellHome, "bin", workerAssetName(target)))).isSymbolicLink(),
            true,
        );
    }
    for (const target of allTargets.filter((c) => !preinstalledTargets().includes(c))) {
        await assert.rejects(lstat(resolve(devshellHome, "bin", workerAssetName(target))), {
            code: "ENOENT",
        });
    }
    const installManifest = JSON.parse(
        await readFile(resolve(current, "portable-devshell-install.json"), "utf8"),
    );
    assert.equal(typeof installManifest.workerReleaseDirectoryUrl, "string");
}

async function writeTransactionalReleaseFixture({
    app,
    failAfterActivation = false,
    failInstanceRestore = false,
    failRuntimeRestore = false,
    recordCwd = false,
    release,
    version,
    workerContent,
}) {
    await rm(app, { force: true, recursive: true });
    await mkdir(resolve(app, "custom"), { recursive: true });
    await mkdir(release, { recursive: true });
    await writePackageManifests(app, { version });
    const cli = resolve(app, "custom", "devshell-entry.js");
    await writeFile(
        cli,
        [
            "#!/usr/bin/env node",
            "import { appendFileSync, existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';",
            "const command = process.argv[2] ?? 'status';",
            "const staged = realpathSync(process.argv[1]).includes('.staging-');",
            "const liveHome = process.env.PORTABLE_DEVSHELL_TEST_LIVE_HOME || '';",
            "const running = process.env.PORTABLE_DEVSHELL_TEST_RUNNING === '1' && !staged && process.env.PORTABLE_DEVSHELL_HOME === liveHome;",
            "const runtimeLog = process.env.PORTABLE_DEVSHELL_TEST_RUNTIME_LOG || '';",
            "const pidFile = `${process.env.PORTABLE_DEVSHELL_HOME || ''}/control/control.pid`;",
            "const controlPid = running && existsSync(pidFile) ? Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10) : undefined;",
            "const record = (line) => { if (runtimeLog) appendFileSync(runtimeLog, `${line}\\n`); };",
            ...(failAfterActivation
                ? [
                      "if (command === 'status' && !staged) { process.stderr.write('post-activation failure\\n'); process.exit(1); }",
                  ]
                : []),
            "if (command === 'status') process.stdout.write(running ? `control: running\\npid: ${controlPid}\\n` : 'control: stopped\\n');",
            "else if (command === 'overview' && running) process.stdout.write(JSON.stringify({ instances: [",
            "  { name: 'ready-local', snapshot: { daemonState: 'running' } },",
            "  { name: 'starting-ssh', snapshot: { daemonState: 'starting' } },",
            "  { name: 'stale-local', snapshot: { daemonState: 'stale' } },",
            "  { name: 'stopped-local', snapshot: { daemonState: 'stopped' } },",
            "  { name: 'reverse-node', snapshot: { daemonState: 'running', reverse: { connected: true } } }",
            "] }));",
            "else if (command === 'stop') { if (controlPid) process.kill(controlPid, 'SIGTERM'); rmSync(pidFile, { force: true }); record('stop'); }",
            ...(failRuntimeRestore
                ? [
                      "else if (command === 'start') { record('candidate-start-failed'); process.stderr.write('real-state start failure\\n'); process.exit(1); }",
                  ]
                : [
                      recordCwd
                          ? "else if (command === 'start') record(`start@${process.cwd()}`);"
                          : "else if (command === 'start') record('start');",
                  ]),
            ...(failInstanceRestore
                ? [
                      "else if (command === 'instance' && process.argv[3] === 'start') { record(`instance:${process.argv[4]}`); if (process.argv[4] === 'ready-local') { if (process.env.PORTABLE_DEVSHELL_TEST_LIVE_HOME) appendFileSync(`${process.env.PORTABLE_DEVSHELL_TEST_LIVE_HOME}/data-before-upgrade.txt`, 'candidate-write\\n'); process.stderr.write('instance restore failure\\n'); process.exit(1); } }",
                  ]
                : [
                      recordCwd
                          ? "else if (command === 'instance' && process.argv[3] === 'start') record(`instance:${process.argv[4]}@${process.cwd()}`);"
                          : "else if (command === 'instance' && process.argv[3] === 'start') record(`instance:${process.argv[4]}`);",
                  ]),
            "else { process.stderr.write(`unsupported test command: ${command}\\n`); process.exit(2); }",
            "",
        ].join("\n"),
        "utf8",
    );
    if (process.platform !== "win32") await chmod(cli, 0o755);
    await packFixture(app, release);
    const worker = resolve(release, workerAssetName());
    await writeFile(worker, workerContent, "utf8");
    await writeChecksum(worker);
}

test("application fixture archive preserves Unicode archive path and members through release extraction", async () => {
    await withWorkspace("release-archive-test", async ({ root }) => {
        const app = resolve(root, "源 空间");
        const destination = resolve(root, "解包 空间");
        const archive = resolve(root, "发布 应用.tar.gz");
        const member = "入口 空间/devshell-entry.js";
        const payload = Buffer.from("console.log('中文参数');\n");
        await mkdir(resolve(app, "入口 空间"), { recursive: true });
        await mkdir(destination);
        await writeFile(resolve(app, member), payload);
        await writeApplicationFixtureArchive(archive, app);
        if (process.platform === "win32") {
            await runWindowsArchiveExtraction(root, archive, destination);
        } else {
            run("tar", ["-xzf", archive, "-C", destination]);
        }
        assert.deepEqual(await readFile(resolve(destination, member)), payload);
    });
});

test("Windows archive extractor parses LF and CRLF sources identically and executes the CRLF-derived payload", async () => {
    const source = (await readScript(ps1Path)).replaceAll("\r\n", "\n");
    assert.match(
        source,
        /Invoke-CandidatePreflight \$stagingDirectory \$homeDirectory \$currentApplicationDirectory/u,
    );
    assert.doesNotMatch(source, /Invoke-CandidatePreflight \$stagingDirectory \$home /u);
    assert.match(source, /process\.env\.PORTABLE_DEVSHELL_HOME\?\.trim\(\)\s*\?\s*undefined/u);
    assert.match(
        await readScript(shPath),
        /process\.env\.PORTABLE_DEVSHELL_HOME\?\.trim\(\)\s*\?\s*undefined/u,
    );
    const crlfSource = source.replaceAll("\n", "\r\n");
    const extracted = await windowsArchiveExtractor(source);
    assert.deepEqual(await windowsArchiveExtractor(crlfSource), extracted);
    assert.ok(extracted.functionSource.startsWith("function Expand-ApplicationArchive("));
    assert.ok(extracted.payload.length > 0);
    for (const input of [source, crlfSource]) {
        await assert.rejects(
            windowsArchiveExtractor(
                input.replace(
                    "function Expand-ApplicationArchive(",
                    "function Missing-ApplicationArchive(",
                ),
            ),
            /installer extraction function must remain directly testable/u,
        );
    }
    await withWorkspace("windows-extractor-crlf-test", async ({ root }) => {
        const archive = resolve(root, "发布 应用.tar.gz");
        const destination = resolve(root, "解包 空间");
        const member = "入口 空间/devshell-entry.js";
        const payload = Buffer.from("console.log('中文参数');\n");
        await mkdir(destination);
        await writeTarEntries(archive, [{ name: member, data: payload }]);
        const result = await runArchivePayload(root, archive, destination, crlfSource);
        assert.equal(result.status, 0, formatOutput(result));
        assert.deepEqual(await readFile(resolve(destination, member)), payload);
        if (process.platform === "win32") {
            await rm(destination, { recursive: true });
            await mkdir(destination);
            await runWindowsArchiveExtraction(root, archive, destination, crlfSource);
            assert.deepEqual(await readFile(resolve(destination, member)), payload);
        }
    });
});

test("Windows installer Node extractor preserves UTF-8 PAX paths, long names and binary contents", async () => {
    await withWorkspace("windows-extractor-test", async ({ root }) => {
        const archive = resolve(root, "发布 应用.tar.gz");
        const destination = resolve(root, "解包 空间");
        const names = [
            "入口 空间/devshell-entry.js",
            `${"a".repeat(120)}.js`,
            `${"prefix/".repeat(15)}entry.js`,
            "large.bin",
            "empty",
        ];
        const payload = Buffer.from(Array.from({ length: 160_001 }, (_, index) => index % 256));
        await mkdir(destination);
        await writeTarEntries(
            archive,
            names.map((name) => ({ name, data: name === "empty" ? Buffer.alloc(0) : payload })),
        );
        const result = await runArchivePayload(root, archive, destination);
        assert.equal(result.status, 0, formatOutput(result));
        for (const name of names) {
            assert.deepEqual(
                await readFile(resolve(destination, name)),
                name === "empty" ? Buffer.alloc(0) : payload,
            );
        }
    });
});

test("Windows installer Node extractor rejects traversal, Windows aliases, unsafe links and duplicate files", async () => {
    await withWorkspace("windows-extractor-safety-test", async ({ root }) => {
        const archive = resolve(root, "archive.tar.gz");
        const destination = resolve(root, "app");
        const cases = [
            ...[
                "../escape",
                "目录/../../escape",
                "/absolute",
                "C:/drive",
                "C:relative",
                "a\\..\\escape",
                "file:stream",
                "NUL.txt",
                "dir/COM1",
                "trailing. /file",
                "trailing./file",
            ].map((name) => [{ name }]),
            [{ name: "link", type: "symlink", linkname: "../outside" }],
            [{ name: "link", type: "link", linkname: "../outside" }],
            [{ name: "link", type: "link", linkname: "missing" }],
            [
                { name: "original", data: Buffer.from("safe") },
                {
                    name: "link",
                    type: "link",
                    linkname: "original",
                    pax: { linkpath: "../escape" },
                },
            ],
            [{ name: "fifo", type: "fifo" }],
            [{ name: "innocent", pax: { path: "../escape" } }],
            [
                { name: "same", data: Buffer.from("first") },
                { name: "same", data: Buffer.from("second") },
            ],
        ];
        for (const entries of cases) {
            await mkdir(destination);
            await writeTarEntries(archive, entries);
            const result = await runArchivePayload(root, archive, destination);
            assert.notEqual(result.status, 0, JSON.stringify(entries));
            assert.match(result.stderr, /Unsafe tar|Unsupported tar|EEXIST/u);
            await assert.rejects(lstat(resolve(root, "escape")), { code: "ENOENT" });
            await rm(destination, { recursive: true, force: true });
        }
    });
});

test("Windows installer Node extractor handles GNU long names and materializes safe hardlinks", async () => {
    await withWorkspace("windows-extractor-gnu-test", async ({ root }) => {
        const archive = resolve(root, "archive.tar.gz");
        const destination = resolve(root, "app");
        const longName = `${"long".repeat(35)}.js`;
        const payload = Buffer.from("GNU file contents\n");
        await mkdir(destination);
        await writeTarEntries(archive, [
            { name: "././@LongLink", data: Buffer.from(`${longName}\0`) },
            { name: "placeholder", data: payload },
            { name: "././@LongLink", data: Buffer.from(`${longName}\0`) },
            { name: "copy.js", type: "link", linkname: "placeholder" },
        ]);
        const tar = gunzipSync(await readFile(archive));
        tar[156] = "L".charCodeAt(0);
        updateTarChecksum(tar.subarray(0, 512));
        tar[2048 + 156] = "K".charCodeAt(0);
        updateTarChecksum(tar.subarray(2048, 2560));
        const fileHeader = tar.subarray(1024, 1536);
        fileHeader.write("ustar ", 257, "ascii");
        fileHeader.write("1234567", 345, "ascii");
        updateTarChecksum(fileHeader);
        await writeFile(archive, gzipSync(tar));
        const result = await runArchivePayload(root, archive, destination);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(await readFile(resolve(destination, longName)), payload);
        assert.deepEqual(await readFile(resolve(destination, "copy.js")), payload);
        assert.equal((await lstat(resolve(destination, "copy.js"))).nlink, 1);
    });
});

test("Windows installer Node extractor rejects corrupt and truncated archives", async () => {
    await withWorkspace("windows-extractor-corrupt-test", async ({ root }) => {
        const archive = resolve(root, "archive.tar.gz");
        const destination = resolve(root, "app");
        await writeTarEntries(archive, [{ name: "entry.js", data: Buffer.from("contents") }]);
        const gzip = await readFile(archive);
        const tar = gunzipSync(gzip);
        const badChecksum = Buffer.from(tar);
        badChecksum[0] ^= 1;
        const badCrc = Buffer.from(gzip);
        badCrc[badCrc.length - 8] ^= 1;
        for (const bytes of [
            gzipSync(badChecksum),
            gzipSync(tar.subarray(0, 514)),
            gzip.subarray(0, gzip.length - 5),
            badCrc,
        ]) {
            await mkdir(destination);
            await writeFile(archive, bytes);
            const result = await runArchivePayload(root, archive, destination);
            assert.notEqual(result.status, 0);
            assert.match(
                result.stderr,
                /Invalid tar checksum|Truncated tar archive|unexpected end|incorrect data check/u,
            );
            await rm(destination, { recursive: true, force: true });
        }
    });
});

test("Windows installer checks Worker ownership before any install work", async () => {
    const source = await readScript(ps1Path);
    const guard = source.indexOf(
        "if ($env:DEVSHELL_WORKER_TOOL -or $env:DEVSHELL_MODEL_CTX_ID -or $env:DEVSHELL_MODEL_PARENT_CALL_ID)",
    );
    assert.ok(guard >= 0 && guard < source.indexOf("$script:InstallStep = 0"));
});

test(
    "Windows installer rejects CLI Worker marker without MCP model context",
    { skip: process.platform !== "win32" },
    () => {
        const result = runInstallerRaw(
            {
                ...externalTerminalEnv(),
                DEVSHELL_WORKER_TOOL: "1",
                PORTABLE_DEVSHELL_RELEASE_BASE_URL: "file:///nonexistent-worker-tool-release",
            },
            true,
        );
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /bash_run/u);
        assert.doesNotMatch(result.stdout, /\[1\/6\]/u);
    },
);

test(
    "Unix installer rejects CLI Worker marker without MCP model context",
    { skip: process.platform === "win32" },
    () => {
        const result = runInstallerRaw(
            {
                ...externalTerminalEnv(),
                DEVSHELL_WORKER_TOOL: "1",
                PORTABLE_DEVSHELL_RELEASE_BASE_URL: "file:///nonexistent-worker-tool-release",
            },
            false,
        );
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /不支持从 DevShell bash_run 自升级/u);
        assert.match(result.stderr, /独立终端或 SSH/u);
        assert.equal(result.stdout, "");
    },
);

test(
    "Unix installer rejects Worker-owned self-upgrades before touching release assets",
    { skip: process.platform === "win32" },
    () => {
        const result = runInstallerRaw(
            {
                ...externalTerminalEnv(),
                DEVSHELL_MODEL_CTX_ID: "ctx-self-upgrade-test",
                DEVSHELL_MODEL_PARENT_CALL_ID: "call-self-upgrade-test",
                PORTABLE_DEVSHELL_RELEASE_BASE_URL: "file:///nonexistent-self-upgrade-release",
            },
            false,
        );
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /不支持从 DevShell bash_run 自升级/u);
        assert.match(result.stderr, /独立终端或 SSH/u);
        assert.doesNotMatch(result.stdout, /\[1\/6\]/u);
    },
);

test(
    "Unix release installer activates the manifest-declared CLI and supports replacement",
    { skip: process.platform === "win32" },
    async () => {
        await withWorkspace("release-install-test", async (ws) => {
            const preflightLog = resolve(ws.root, "preflight.jsonl");
            const applicationVersion = "9.8.7-test";
            await mkdir(resolve(ws.app, "custom"), { recursive: true });
            await mkdir(ws.release, { recursive: true });
            await mkdir(ws.home, { recursive: true });
            await mkdir(ws.binDirectory, { recursive: true });
            const preexistingPi = resolve(ws.binDirectory, "pi");
            await writeFile(preexistingPi, "preexisting pi\n", "utf8");
            await writePackageManifests(ws.app, {
                updatePreflight: true,
                version: applicationVersion,
            });
            await writePreflightStub(
                ws.app,
                [
                    'import { appendFileSync } from "node:fs";',
                    "export async function preflightControlUpdate(options = {}) {",
                    "  const log = process.env.PORTABLE_DEVSHELL_TEST_PREFLIGHT_LOG;",
                    "  if (log) appendFileSync(log, `${JSON.stringify({ currentApplicationDirectory: options.currentApplicationDirectory ?? null })}\\n`);",
                    "  return { extensions: { checkedGenerations: 0 }, migration: { domains: [], required: false }, rollback: { blockers: [], feasible: true } };",
                    "}",
                    "",
                ].join("\n"),
            );
            const cli = resolve(ws.app, "custom", "devshell-entry.js");
            await writeFile(
                cli,
                [
                    "#!/usr/bin/env node",
                    "const command = process.argv[2] ?? 'status';",
                    "if (command === 'status') process.stdout.write('control: stopped\\n');",
                    "else if (command === 'stop') process.exit(0);",
                    "else { process.stderr.write(`unsupported test command: ${command}\\n`); process.exit(2); }",
                    "",
                ].join("\n"),
                "utf8",
            );
            await chmod(cli, 0o755);
            await packFixture(ws.app, ws.release);
            await writeFakeWorkers(ws.release);

            const env = { ...ws.environment, PORTABLE_DEVSHELL_TEST_PREFLIGHT_LOG: preflightLog };
            runInstaller(env);
            const readPreflights = async () =>
                (await readLines(preflightLog)).map((line) => JSON.parse(line));
            assert.deepEqual(await readPreflights(), [{ currentApplicationDirectory: null }]);
            await assertInstalledLayout({ ...ws, applicationVersion });
            assert.equal(await readFile(preexistingPi, "utf8"), "preexisting pi\n");

            runInstaller(env);
            assert.deepEqual(await readPreflights(), [
                { currentApplicationDirectory: null },
                { currentApplicationDirectory: resolve(ws.installRoot, "current") },
            ]);
            await assertInstalledLayout({ ...ws, applicationVersion });
            assert.equal(await readFile(preexistingPi, "utf8"), "preexisting pi\n");
        });
    },
);

test(
    "Unix release installer restores the Control and managed instances that were running before replacement",
    { skip: process.platform === "win32" },
    async () => {
        await withWorkspace("release-runtime-restore-test", async (ws) => {
            const calls = resolve(ws.root, "calls.log");
            const applicationVersion = "9.8.7-runtime-restore";
            const target = hostTarget();
            const hostAsset = workerAssetName(target);
            const expectedWorkerSha = createHash("sha256")
                .update(`fake worker ${target}\n`)
                .digest("hex");
            const preparedWorker = resolve(
                ws.devshellHome,
                "workers",
                target,
                expectedWorkerSha,
                "devshell-worker",
            );
            const oldVersionDirectory = resolve(ws.installRoot, "versions", "9.8.6-old");

            await mkdir(resolve(ws.app, "custom"), { recursive: true });
            await mkdir(resolve(oldVersionDirectory, "custom"), { recursive: true });
            await mkdir(ws.release, { recursive: true });
            await mkdir(ws.home, { recursive: true });
            await mkdir(resolve(ws.devshellHome, "bin"), { recursive: true });
            await writeFile(resolve(ws.devshellHome, "bin", hostAsset), "old-worker-alias\n");
            await writeFile(
                resolve(ws.devshellHome, "bin", "devshell-worker"),
                "old-default-alias\n",
            );

            await writePackageManifests(oldVersionDirectory, { version: "9.8.6-old" });
            const oldCli = resolve(oldVersionDirectory, "custom", "devshell-entry.js");
            await writeFile(
                oldCli,
                [
                    "#!/usr/bin/env node",
                    "import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';",
                    "import { resolve } from 'node:path';",
                    `const calls = ${JSON.stringify(calls)};`,
                    `const pidFile = ${JSON.stringify(resolve(ws.devshellHome, "control", "control.pid"))};`,
                    `const workerPath = ${JSON.stringify(preparedWorker)};`,
                    `const installRoot = ${JSON.stringify(ws.installRoot)};`,
                    `const hostAsset = ${JSON.stringify(hostAsset)};`,
                    "const command = process.argv[2] ?? 'status';",
                    "const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);",
                    "if (command === 'status') process.stdout.write(`control: running\\npid: ${pid}\\n`);",
                    "else if (command === 'overview') process.stdout.write(JSON.stringify({ instances: [",
                    "  { name: 'ready-local', snapshot: { daemonState: 'running' } },",
                    "  { name: 'starting-ssh', snapshot: { daemonState: 'starting' } },",
                    "  { name: 'stale-local', snapshot: { daemonState: 'stale' } },",
                    "  { name: 'stopped-local', snapshot: { daemonState: 'stopped' } },",
                    "  { name: 'reverse-node', snapshot: { daemonState: 'running', reverse: { connected: true } } }",
                    "] }));",
                    "else if (command === 'stop') {",
                    "  const backupReady = readdirSync(installRoot).filter(name => name.startsWith('.worker-activation-backup-')).some(name => existsSync(resolve(installRoot, name, hostAsset)) && existsSync(resolve(installRoot, name, 'devshell-worker')));",
                    "  appendFileSync(calls, `old:prepared:${existsSync(workerPath)}:${backupReady}\\n`);",
                    "  process.kill(pid, 'SIGTERM'); rmSync(pidFile, { force: true }); appendFileSync(calls, 'old:stop\\n');",
                    "}",
                    "else process.exit(2);",
                    "",
                ].join("\n"),
                "utf8",
            );
            await chmod(oldCli, 0o755);
            await symlink("versions/9.8.6-old", resolve(ws.installRoot, "current"));
            ws.trackChild(await startFakeControl(oldVersionDirectory, ws.devshellHome));

            await writePackageManifests(ws.app, { version: applicationVersion });
            const cli = resolve(ws.app, "custom", "devshell-entry.js");
            await writeFile(
                cli,
                [
                    "#!/usr/bin/env node",
                    "import { appendFileSync } from 'node:fs';",
                    `const calls = ${JSON.stringify(calls)};`,
                    `const liveHome = ${JSON.stringify(ws.devshellHome)};`,
                    "const command = process.argv[2] ?? 'status';",
                    "if (command === 'status') process.stdout.write(process.env.PORTABLE_DEVSHELL_HOME === liveHome ? 'control: running\\n' : 'control: stopped\\n');",
                    "else if (command === 'start') appendFileSync(calls, 'new:start\\n');",
                    "else if (command === 'instance' && process.argv[3] === 'start') appendFileSync(calls, `new:instance:${process.argv[4]}\\n`);",
                    "else process.exit(2);",
                    "",
                ].join("\n"),
                "utf8",
            );
            await chmod(cli, 0o755);
            await packFixture(ws.app, ws.release);
            await writeFakeWorkers(ws.release);

            const result = runInstaller(ws.environment);
            assert.deepEqual(await readLines(calls), [
                "old:prepared:true:true",
                "old:stop",
                "new:start",
                "new:instance:ready-local",
                "new:instance:starting-ssh",
                "new:instance:stale-local",
            ]);
            assert.match(result.stdout, /恢复.*3.*实例/u);
        });
    },
);

test("Unix release installer stages workers and backs up aliases before shutdown, then atomically switches links", async () => {
    const source = (await readScript(shPath)).replace(/\r\n/gu, "\n");
    const workerPreparation = source.indexOf('    prepare_worker "$target"');
    const backupPreparation = source.indexOf("\nbackup_worker_aliases\n", workerPreparation);
    const shutdown = source.indexOf(
        'if ! stop_installed_control "$current_cli"; then',
        backupPreparation,
    );
    const activation = source.indexOf(
        'replace_symlink "versions/$version" "$current_link"',
        shutdown,
    );
    assert.ok(workerPreparation >= 0 && backupPreparation > workerPreparation);
    assert.ok(
        shutdown > backupPreparation,
        "Worker preparation and aliases backup must precede shutdown",
    );
    assert.ok(activation > shutdown, "Application activation follows shutdown");
    assert.match(source, /renameSync\(process\.argv\[1\], process\.argv\[2\]\)/u);
    assert.doesNotMatch(
        source.slice(activation, source.indexOf('step "验证安装结果"', activation)),
        /rm -f "\$command_link"/u,
    );
});

test(
    "Unix release installer rejects an application that cannot start before activation",
    { skip: process.platform === "win32" },
    async () => {
        await withWorkspace("release-broken-test", async (ws) => {
            await mkdir(resolve(ws.app, "dist"), { recursive: true });
            await mkdir(ws.release, { recursive: true });
            await mkdir(ws.home, { recursive: true });
            await writePackageManifests(ws.app, {
                bin: "./dist/CliMain.js",
                version: "9.8.8-broken",
            });
            const cli = resolve(ws.app, "dist", "CliMain.js");
            await writeFile(
                cli,
                "#!/usr/bin/env node\nimport './missing-runtime-module.js';\n",
                "utf8",
            );
            await chmod(cli, 0o755);
            await packFixture(ws.app, ws.release);
            await writeFakeWorkers(ws.release);

            const result = runInstallerRaw(ws.environment, false);
            assert.notEqual(result.status, 0, `${result.stdout}${result.stderr}`);
            await assert.rejects(lstat(resolve(ws.installRoot, "current")), { code: "ENOENT" });
        });
    },
);

for (const unicode of [false, true]) {
    test(
        `Windows release installer activates and replaces an application (${unicode ? "Unicode paths" : "ASCII paths"})`,
        { skip: process.platform !== "win32" },
        async () => {
            await withWorkspace(
                "windows-release-install-test",
                async (ws) => {
                    const applicationVersion = "9.8.7-windows-test";
                    const cliDirectory = unicode ? "入口 空间" : "custom";
                    await mkdir(resolve(ws.app, cliDirectory), { recursive: true });
                    await mkdir(ws.release, { recursive: true });
                    await mkdir(ws.home, { recursive: true });
                    await writePackageManifests(ws.app, {
                        bin: `./${cliDirectory}/devshell-entry.js`,
                        version: applicationVersion,
                    });
                    await writeFile(
                        resolve(ws.app, cliDirectory, "devshell-entry.js"),
                        [
                            "#!/usr/bin/env node",
                            "const command = process.argv[2] ?? 'status';",
                            "if (command === 'status') process.stdout.write('control: stopped\\n');",
                            "else if (command === 'stop') process.exit(0);",
                            "else if (command === 'args') { process.stdout.write(JSON.stringify({ args: process.argv.slice(3), cwd: process.cwd() })); process.exit(17); }",
                            "else { process.stderr.write(`unsupported test command: ${command}\\n`); process.exit(2); }",
                            "",
                        ].join("\n"),
                        "utf8",
                    );
                    await packFixture(ws.app, ws.release, { jsTar: true });
                    await writeFakeWorkers(ws.release);

                    runInstaller(ws.environment, true);
                    const command = resolve(ws.binDirectory, "devshell.cmd");
                    const bytes = await readFile(command);
                    assert.ok(
                        bytes.every((byte) => byte < 128),
                        "batch source must be ASCII without a BOM",
                    );
                    for (const codepage of [437, 936, 65001]) {
                        const commandResult = spawnSync(
                            `chcp ${codepage} >nul && "%DEVSHELL_TEST_COMMAND%" status`,
                            {
                                cwd: ws.home,
                                encoding: "utf8",
                                env: { ...ws.environment, DEVSHELL_TEST_COMMAND: command },
                                shell: true,
                                timeout: 15_000,
                            },
                        );
                        assert.equal(commandResult.status, 0, formatOutput(commandResult));
                        assert.match(commandResult.stdout, /control: stopped/u);
                    }
                    const argsResult = spawnSync(
                        '"%DEVSHELL_TEST_COMMAND%" args "two words" "中文参数"',
                        {
                            cwd: ws.home,
                            encoding: "utf8",
                            env: { ...ws.environment, DEVSHELL_TEST_COMMAND: command },
                            shell: true,
                            timeout: 15_000,
                        },
                    );
                    assert.equal(argsResult.status, 17, `${argsResult.stdout}${argsResult.stderr}`);
                    assert.deepEqual(JSON.parse(argsResult.stdout), {
                        args: ["two words", "中文参数"],
                        cwd: ws.home,
                    });
                    runInstaller(ws.environment, true);
                    assert.deepEqual(await readFile(command), bytes);
                    await assert.rejects(lstat(resolve(ws.binDirectory, "pi.cmd")), {
                        code: "ENOENT",
                    });
                    for (const target of preinstalledTargets()) {
                        assert.equal(
                            (
                                await lstat(
                                    resolve(ws.devshellHome, "bin", workerAssetName(target)),
                                )
                            ).isFile(),
                            true,
                        );
                    }
                    for (const target of allTargets.filter(
                        (c) => !preinstalledTargets().includes(c),
                    )) {
                        await assert.rejects(
                            lstat(resolve(ws.devshellHome, "bin", workerAssetName(target))),
                            { code: "ENOENT" },
                        );
                    }
                },
                { binUnderHome: true, unicode, windows: true },
            );
        },
    );
}

test(
    "Unix release installer rolls back application and worker aliases as one transaction",
    { skip: process.platform === "win32" },
    async () => verifyTransactionalRollback(false),
);

test(
    "Unix release installer restores devshell after candidate failure without touching a preexisting pi command",
    { skip: process.platform === "win32" },
    async () => {
        await withWorkspace("release-command-rollback-test", async (ws) => {
            await mkdir(ws.binDirectory, { recursive: true });
            await writeFile(resolve(ws.binDirectory, "devshell"), "original devshell\n", {
                mode: 0o755,
            });
            await writeFile(resolve(ws.binDirectory, "pi"), "original pi\n", { mode: 0o755 });
            await writeTransactionalReleaseFixture({
                app: ws.app,
                failAfterActivation: true,
                release: ws.release,
                version: "9.8.8-command-rollback",
                workerContent: "candidate-worker\n",
            });
            const failed = runInstallerRaw(ws.environment, false);
            assert.notEqual(failed.status, 0, `${failed.stdout}${failed.stderr}`);
            assert.equal(
                await readFile(resolve(ws.binDirectory, "devshell"), "utf8"),
                "original devshell\n",
            );
            assert.equal(await readFile(resolve(ws.binDirectory, "pi"), "utf8"), "original pi\n");
            assert.equal((await lstat(resolve(ws.binDirectory, "devshell"))).isFile(), true);
            assert.equal((await lstat(resolve(ws.binDirectory, "pi"))).isFile(), true);
        });
    },
);

async function runUnixRunningRollbackScenario({
    candidateFixture,
    liveGenerationOverride,
    oldVersion,
    prefix,
    setupBeforeCandidate,
    verify,
}) {
    await withWorkspace(prefix, async (ws) => {
        const env = {
            ...ws.environment,
            PORTABLE_DEVSHELL_TEST_LIVE_HOME: ws.devshellHome,
            PORTABLE_DEVSHELL_TEST_RUNTIME_LOG: ws.runtimeLog,
        };
        await writeTransactionalReleaseFixture({
            app: ws.app,
            release: ws.release,
            version: oldVersion,
            workerContent: "old-worker\n",
        });
        runInstaller(env, false);
        const liveDir =
            liveGenerationOverride === undefined
                ? resolve(ws.installRoot, "versions", oldVersion)
                : resolve(ws.installRoot, "versions", liveGenerationOverride);
        const control = ws.trackChild(await startFakeControl(liveDir, ws.devshellHome));
        await setupBeforeCandidate?.(ws);
        await writeTransactionalReleaseFixture({
            app: ws.app,
            release: ws.release,
            workerContent: "new-worker\n",
            ...candidateFixture,
        });
        const failed = runInstallerRaw({ ...env, PORTABLE_DEVSHELL_TEST_RUNNING: "1" }, false);
        assert.notEqual(failed.status, 0, `${failed.stdout}${failed.stderr}`);
        await verify({ control, failed, ws });
    });
}

test(
    "Unix release installer restores the previous running runtime after rollback",
    { skip: process.platform === "win32" },
    async () => {
        await runUnixRunningRollbackScenario({
            candidateFixture: { failAfterActivation: true, version: "9.8.8-runtime-broken" },
            oldVersion: "9.8.7-runtime-old",
            prefix: "release-runtime-rollback-test",
            verify: async ({ ws }) => {
                assert.deepEqual(await readLines(ws.runtimeLog), [
                    "stop",
                    "start",
                    "instance:ready-local",
                    "instance:starting-ssh",
                    "instance:stale-local",
                ]);
                assert.equal(await readInstalledVersion(ws.installRoot), "9.8.7-runtime-old");
            },
        });
    },
);

test(
    "Unix release installer rejects stale activation before stopping a different running Control",
    { skip: process.platform === "win32" },
    async () => {
        await runUnixRunningRollbackScenario({
            candidateFixture: { version: "9.9.0-candidate" },
            liveGenerationOverride: "9.8.9-actually-running",
            oldVersion: "9.8.7-activated",
            prefix: "release-stale-activation-test",
            verify: async ({ control, failed, ws }) => {
                assert.match(failed.stderr, /不属于当前激活的 application generation/u);
                assert.equal(await readInstalledVersion(ws.installRoot), "9.8.7-activated");
                assert.equal(await readFile(ws.runtimeLog, "utf8").catch(() => ""), "");
                assert.doesNotThrow(() => process.kill(control.pid, 0));
            },
        });
    },
);

test(
    "Unix release installer rolls back when the candidate Control cannot restore real state",
    { skip: process.platform === "win32" },
    async () => {
        await runUnixRunningRollbackScenario({
            candidateFixture: { failRuntimeRestore: true, version: "9.8.8-runtime-new" },
            oldVersion: "9.8.7-runtime-old",
            prefix: "release-real-runtime-failure-test",
            verify: async ({ failed, ws }) => {
                assert.match(failed.stderr, /候选 Control 无法恢复真实运行态/u);
                assert.equal(await readInstalledVersion(ws.installRoot), "9.8.7-runtime-old");
                assert.deepEqual(await readLines(ws.runtimeLog), [
                    "stop",
                    "candidate-start-failed",
                    "stop",
                    "start",
                    "instance:ready-local",
                    "instance:starting-ssh",
                    "instance:stale-local",
                ]);
                assert.equal(await countEntries(ws.installRoot, ".worker-activation-backup-"), 0);
            },
        });
    },
);

test(
    "Unix release installer restores the previous version on instance failure with no explicit schema migration",
    { skip: process.platform === "win32" },
    async () => {
        let persistentMarker;
        await runUnixRunningRollbackScenario({
            candidateFixture: { failInstanceRestore: true, version: "9.8.8-instance-new" },
            oldVersion: "9.8.7-instance-old",
            prefix: "release-instance-runtime-failure-test",
            setupBeforeCandidate: async ({ devshellHome }) => {
                persistentMarker = resolve(devshellHome, "data-before-upgrade.txt");
                await writeFile(persistentMarker, "original-state\n");
            },
            verify: async ({ failed, ws }) => {
                assert.match(failed.stderr, /恢复旧程序及持久状态/u);
                assert.equal(await readInstalledVersion(ws.installRoot), "9.8.7-instance-old");
                assert.equal(await readFile(persistentMarker, "utf8"), "original-state\n");
                const runtimeEvents = await readLines(ws.runtimeLog);
                assert.deepEqual(runtimeEvents.slice(0, 5), [
                    "stop",
                    "start",
                    "instance:ready-local",
                    "instance:starting-ssh",
                    "instance:stale-local",
                ]);
                assert.ok(runtimeEvents.slice(5).includes("stop"));
                assert.ok(runtimeEvents.slice(5).includes("start"));
                assert.equal(await countEntries(ws.installRoot, ".worker-activation-backup-"), 0);
            },
        });
    },
);

test(
    "Windows release installer rolls back application and worker aliases as one transaction",
    { skip: process.platform !== "win32" },
    async () => verifyTransactionalRollback(true),
);

for (const [label, bytes] of [
    ["UTF-8 BOM and Unicode without final newline", Buffer.from("\ufeff@echo off\r\nrem 原命令")],
    [
        "legacy codepage bytes",
        Buffer.from([0x40, 0x72, 0x65, 0x6d, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x0d, 0x0a]),
    ],
    ["empty command", Buffer.alloc(0)],
]) {
    test(
        `Windows installer restores exact previous CMD bytes: ${label}`,
        { skip: process.platform !== "win32" },
        async () => verifyTransactionalRollback(true, bytes),
    );
}

test("Windows release installer snapshots persistent state before activation and rolls back on migration or restore failure", async () => {
    const source = await readScript(ps1Path);
    for (const pattern of [
        /function Assert-SafePersistentRoot/u,
        /function Remove-DirectoryFailClosed/u,
        /function Backup-PersistentState/u,
        /function Restore-PersistentState/u,
        /function Remove-DirectoryFailClosed[\s\S]*?Remove-Item -Recurse -Force -ErrorAction Stop -LiteralPath \$Path[\s\S]*?if \(Test-Path -LiteralPath \$Path\) \{[\s\S]*?throw/u,
        /\$workerBackupDirectory = Join-Path \$installRoot "\.worker-activation-backup-\$PID"/u,
        /\$persistentBackupDirectory = Join-Path \$installRoot "\.persistent-backup-\$version-\$PID"/u,
        /\$extensionDataDirectory = Join-Path \$localAppData "portable-devshell\\extension-data"/u,
    ]) {
        assert.match(source, pattern);
    }
    const restoreFnStart = source.indexOf("function Restore-PersistentState");
    const restoreFnEnd = source.indexOf("function Backup-WorkerAliases", restoreFnStart);
    assert.ok(restoreFnStart >= 0 && restoreFnEnd > restoreFnStart);
    assert.doesNotMatch(
        source.slice(restoreFnStart, restoreFnEnd),
        /ErrorAction SilentlyContinue/u,
        "Restore-PersistentState must fail closed on locked directories instead of silently continuing",
    );

    const markers = [
        "        Stop-InstalledControl $currentCli $devshellHome",
        "            Backup-PersistentState $devshellHome $extensionDataDirectory $persistentBackupDirectory $homeDirectory",
        "            Activate-Worker $target $devshellHome",
        "        if ($migrationRequired) {",
        "            $persistentStateMutated = $true",
        "& node $cliPath migrate",
        "        Restore-InstalledControl $cliPath $runtimeState",
        "        Restore-InstalledInstances $cliPath $runtimeState",
        "        $activated = $true",
        "    } finally {",
        "Restore-PersistentState $devshellHome $extensionDataDirectory $persistentBackupDirectory $persistentBackupReady $homeDirectory",
        "Restore-WorkerAliases $targets $devshellHome $workerBackupDirectory",
        "Restore-InstalledRuntimeState $currentCli $runtimeState",
    ];
    let cursor = -1;
    const positions = markers.map((marker) => {
        cursor = source.indexOf(marker, Math.max(0, cursor));
        assert.ok(cursor >= 0, `expected ordered marker: ${marker}`);
        return cursor;
    });
    const rollbackBody = source.slice(positions[9], positions[10]);
    assert.match(rollbackBody, /Remove-DirectoryFailClosed \$currentDirectory/u);
    assert.match(rollbackBody, /Remove-DirectoryFailClosed \$versionDirectory/u);
    assert.doesNotMatch(
        rollbackBody,
        /Remove-Item -Recurse -Force -ErrorAction SilentlyContinue \$(?:currentDirectory|versionDirectory)/u,
    );
    assert.doesNotMatch(source, /-and -not \$migrationStarted/u);
    assert.doesNotMatch(source, /elseif \(Test-Path -LiteralPath \$persistentBackupDirectory\)/u);
});

test(
    "Windows release installer rolls back app, aliases, and persistent state after a migration child dies",
    { skip: process.platform !== "win32" },
    async () =>
        verifyWindowsMigrationFailure({
            crash: true,
            expectedEvents: [
                "stop",
                "context-committed",
                "start",
                "instance:ready-local",
                "instance:starting-ssh",
                "instance:stale-local",
            ],
            expectedError: /migration 失败/u,
        }),
);

test(
    "Windows release installer rolls back app, aliases, and persistent state when candidate Control restore fails",
    { skip: process.platform !== "win32" },
    async () =>
        verifyWindowsMigrationFailure({
            crash: false,
            expectedEvents: [
                "stop",
                "context-committed",
                "audit-committed",
                "candidate-start-failed",
                "stop",
                "start",
                "instance:ready-local",
                "instance:starting-ssh",
                "instance:stale-local",
            ],
            expectedError: /无法恢复安装前运行的 control/u,
        }),
);

async function enableMigrationPreflight(app, rollbackFeasible) {
    const manifestPath = resolve(app, "portable-devshell-install.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await writeFile(manifestPath, JSON.stringify({ ...manifest, updatePreflight: true }));
    await writePreflightStub(
        app,
        `export async function preflightControlUpdate() { return { extensions: { checkedGenerations: 0 }, migration: { required: true }, rollback: { feasible: ${rollbackFeasible} } }; }\n`,
    );
}

async function verifyWindowsMigrationFailure({ crash, expectedEvents, expectedError }) {
    await withWorkspace(
        "windows-release-migration-failure",
        async (ws) => {
            const env = {
                ...ws.environment,
                PORTABLE_DEVSHELL_TEST_LIVE_HOME: ws.devshellHome,
                PORTABLE_DEVSHELL_TEST_EXTENSION_DATA: ws.extensionData,
                PORTABLE_DEVSHELL_TEST_RUNTIME_LOG: ws.runtimeLog,
            };
            await writeTransactionalReleaseFixture({
                app: ws.app,
                release: ws.release,
                version: "9.8.7-old-windows",
                workerContent: "old-worker\n",
            });
            runInstaller(env, true);
            ws.trackChild(
                await startFakeControl(resolve(ws.installRoot, "current"), ws.devshellHome),
            );
            await writeFile(
                resolve(ws.devshellHome, "context.json"),
                JSON.stringify({ version: 1, sentinel: "context" }),
            );
            await writeFile(
                resolve(ws.devshellHome, "audit.json"),
                JSON.stringify({ version: 2, sentinel: "audit" }),
            );
            await mkdir(ws.extensionData, { recursive: true });
            await writeFile(resolve(ws.extensionData, "host.json"), "old-host");

            await writeTransactionalReleaseFixture({
                app: ws.app,
                failRuntimeRestore: true,
                release: ws.release,
                version: "9.8.8-new-windows",
                workerContent: "new-worker\n",
            });
            const cli = resolve(ws.app, "custom", "devshell-entry.js");
            const original = await readFile(cli, "utf8");
            const migration = [
                "import { openSync, writeFileSync, fsyncSync, closeSync, renameSync } from 'node:fs';",
                "if (process.argv[2] === 'migrate') {",
                "  const home = process.env.PORTABLE_DEVSHELL_HOME;",
                "  const ext = process.env.PORTABLE_DEVSHELL_TEST_EXTENSION_DATA;",
                "  const commit = (domain, version) => { const pending = `${home}/${domain}.pending`; const fd = openSync(pending, 'w'); writeFileSync(fd, JSON.stringify({ version, sentinel: domain })); fsyncSync(fd); closeSync(fd); renameSync(pending, `${home}/${domain}.json`); appendFileSync(process.env.PORTABLE_DEVSHELL_TEST_RUNTIME_LOG, `${domain}-committed\\n`); };",
                "  commit('context', 2);",
                "  writeFileSync(`${ext}/host.json`, 'new-host');",
                "  writeFileSync(`${home}/new-domain.json`, 'partial-only');",
                ...(crash ? ["  process.kill(process.pid, 'SIGKILL');"] : []),
                "  commit('audit', 3);",
                "  process.exit(0);",
                "}",
            ].join("\n");
            await writeFile(
                cli,
                original.replace("const command =", `${migration}\nconst command =`),
            );
            await enableMigrationPreflight(ws.app, false);
            await packFixture(ws.app, ws.release);

            const failed = runInstallerRaw({ ...env, PORTABLE_DEVSHELL_TEST_RUNNING: "1" }, true);
            assert.equal(failed.error, undefined);
            assert.notEqual(failed.status, 0, `${failed.stdout}${failed.stderr}`);
            assert.match(failed.stderr, expectedError);
            assert.doesNotMatch(failed.stdout, /已安装 portable-devshell/u);
            assert.equal(await readInstalledVersion(ws.installRoot), "9.8.7-old-windows");
            assert.equal(
                await readFile(resolve(ws.devshellHome, "bin", workerAssetName()), "utf8"),
                "old-worker\n",
            );
            assert.equal(
                await readFile(resolve(ws.devshellHome, "bin", "devshell-worker.exe"), "utf8"),
                "old-worker\n",
            );
            assert.deepEqual(
                JSON.parse(await readFile(resolve(ws.devshellHome, "context.json"), "utf8")),
                { version: 1, sentinel: "context" },
            );
            assert.deepEqual(
                JSON.parse(await readFile(resolve(ws.devshellHome, "audit.json"), "utf8")),
                { version: 2, sentinel: "audit" },
            );
            assert.equal(
                await readFile(resolve(ws.extensionData, "host.json"), "utf8"),
                "old-host",
            );
            await assert.rejects(lstat(resolve(ws.devshellHome, "new-domain.json")), {
                code: "ENOENT",
            });
            assert.deepEqual(await readLines(ws.runtimeLog), expectedEvents);
            assert.equal(await countEntries(ws.installRoot, ".persistent-backup-"), 0);
            assert.equal(await countEntries(ws.installRoot, ".worker-activation-backup-"), 0);
        },
        { windows: true },
    );
}

test("Windows release installer prepares rollback state before entering Control shutdown", async () => {
    const source = await readScript(ps1Path);
    const prepare = source.indexOf(
        "    Backup-WorkerAliases $targets $devshellHome $workerBackupDirectory",
    );
    const transaction = source.indexOf("    try {", prepare);
    const shutdown = source.indexOf(
        "        Stop-InstalledControl $currentCli $devshellHome",
        transaction,
    );
    assert.ok(prepare >= 0, "Worker activation backup must be present");
    assert.ok(transaction > prepare, "rollback scope must start after backup preparation");
    assert.ok(shutdown > transaction, "Control shutdown must execute inside the rollback scope");
});

test("Windows release installer stages all application and Worker copies before shutdown", async () => {
    const source = await readScript(ps1Path);
    const preparedApp = source.indexOf(
        "Copy-Item -Recurse -Force -LiteralPath $stagingDirectory -Destination $preparedCurrentDirectory",
    );
    const preparedWorker = source.indexOf("Prepare-Worker $target $temporary $devshellHome");
    const shutdown = source.indexOf(
        "Stop-InstalledControl $currentCli $devshellHome",
        preparedWorker,
    );
    const activateApp = source.indexOf(
        "Move-Item -LiteralPath $preparedCurrentDirectory -Destination $currentDirectory",
        shutdown,
    );
    assert.ok(preparedApp >= 0 && preparedWorker > preparedApp);
    assert.ok(
        shutdown > preparedWorker,
        "Worker files and prepared application must precede shutdown",
    );
    assert.ok(activateApp > shutdown, "The prepared application is renamed after shutdown");
    assert.doesNotMatch(source.slice(shutdown, activateApp), /Copy-Item -Recurse/u);
});

test("Windows launcher Node payload preserves Unicode path, argv, cwd and exit code", async () => {
    await withWorkspace("windows-launcher-payload", async ({ root }) => {
        const cli = resolve(root, "入口 空间", "entry.mjs");
        await mkdir(resolve(cli, ".."), { recursive: true });
        await writeFile(
            cli,
            "process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd() })); process.exit(17);\n",
        );
        const template = (await readScript(ps1Path)).match(/\$launcher = "([^"\r\n]+)"/u)?.[1];
        assert.ok(template, "exercise the actual installer payload");
        const payload = template.replace(
            "$encodedCliPath",
            Buffer.from(cli, "utf8").toString("base64"),
        );
        const outputPath = resolve(root, "output.json");
        const output = await open(outputPath, "w");
        try {
            const result = spawnSync(
                process.execPath,
                ["-e", payload, "--", "two words", "中文参数", "--flag"],
                { cwd: root, stdio: ["ignore", output.fd, "inherit"], timeout: 15_000 },
            );
            assert.equal(result.error, undefined);
            assert.equal(result.status, 17);
        } finally {
            await output.close();
        }
        assert.deepEqual(JSON.parse(await readFile(outputPath, "utf8")), {
            argv: [cli, "two words", "中文参数", "--flag"],
            cwd: root,
        });
    });
});

for (const shell of ["sh", "bash"]) {
    for (const scenario of [
        "early-TERM",
        "partial-TERM",
        "partial-HUP",
        "partial-INT",
        "failure",
        "success",
        "launch-gap",
    ]) {
        test(
            `Unix migration rollback ordering: ${shell} ${scenario}`,
            { skip: process.platform === "win32", timeout: 30_000 },
            async () => verifyUnixMigrationInterruption(shell, scenario),
        );
    }
}

async function verifyUnixMigrationInterruption(shell, scenario) {
    await withWorkspace(
        "release-migration-interruption",
        async (ws) => {
            const writerPidFile = resolve(ws.root, "writer.pid");
            const readyFile = resolve(ws.root, "writer.ready");
            const oldVersion = "9.8.7-migration-old";
            const newVersion = "9.8.8-migration-new";
            const env = {
                ...ws.environment,
                USERPROFILE: ws.home,
                XDG_RUNTIME_DIR: resolve(ws.root, "runtime"),
                TMPDIR: resolve(ws.root, "tmp"),
                PORTABLE_DEVSHELL_TEST_LIVE_HOME: ws.devshellHome,
                PORTABLE_DEVSHELL_TEST_RUNTIME_LOG: ws.runtimeLog,
                PORTABLE_DEVSHELL_TEST_WRITER_PID: writerPidFile,
                PORTABLE_DEVSHELL_TEST_READY: readyFile,
                PORTABLE_DEVSHELL_TEST_EXTENSION_DATA: ws.extensionData,
                PORTABLE_DEVSHELL_TEST_SCENARIO: scenario,
            };
            let writerPid;
            try {
                for (const dir of [env.HOME, env.TMPDIR, env.XDG_RUNTIME_DIR]) {
                    await mkdir(dir, { recursive: true });
                }
                await writeTransactionalReleaseFixture({
                    app: ws.app,
                    release: ws.release,
                    version: oldVersion,
                    workerContent: "old-worker\n",
                });
                const oldCli = resolve(ws.app, "custom", "devshell-entry.js");
                await writeFile(
                    oldCli,
                    (await readFile(oldCli, "utf8")).replace(
                        "const command =",
                        [
                            "if (process.argv[2] === 'start') {",
                            "  const pidFile = process.env.PORTABLE_DEVSHELL_TEST_WRITER_PID;",
                            "  const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : undefined;",
                            "  let alive = false; if (pid) { try { process.kill(pid, 0); alive = true; } catch {} }",
                            "  const state = readFileSync(`${process.env.PORTABLE_DEVSHELL_HOME}/config.json`, 'utf8');",
                            "  const extension = readFileSync(`${process.env.PORTABLE_DEVSHELL_TEST_EXTENSION_DATA}/host.json`, 'utf8');",
                            "  appendFileSync(process.env.PORTABLE_DEVSHELL_TEST_RUNTIME_LOG, `old-start:${alive ? 'writer-alive' : 'writer-dead'}:${state}:${extension}\\n`);",
                            "  if (alive || state !== 'old-config' || extension !== 'old-host') process.exit(99);",
                            "}",
                            "const command =",
                        ].join("\n"),
                    ),
                );
                await packFixture(ws.app, ws.release);
                runInstaller(env, false);
                await writeFile(resolve(ws.devshellHome, "config.json"), "old-config");
                await writeFile(resolve(ws.devshellHome, "audit.json"), "old-audit");
                await mkdir(ws.extensionData, { recursive: true });
                await writeFile(resolve(ws.extensionData, "host.json"), "old-host");
                ws.trackChild(
                    await startFakeControl(
                        resolve(ws.installRoot, "versions", oldVersion),
                        ws.devshellHome,
                    ),
                );
                await writeTransactionalReleaseFixture({
                    app: ws.app,
                    release: ws.release,
                    version: newVersion,
                    workerContent: "new-worker\n",
                });
                const candidateCli = resolve(ws.app, "custom", "devshell-entry.js");
                await writeFile(
                    candidateCli,
                    (await readFile(candidateCli, "utf8")).replace(
                        "const command =",
                        [
                            "import { writeFileSync, openSync, fsyncSync, closeSync, renameSync } from 'node:fs';",
                            "if (process.argv[2] === 'migrate') {",
                            "  const scenario = process.env.PORTABLE_DEVSHELL_TEST_SCENARIO;",
                            "  writeFileSync(process.env.PORTABLE_DEVSHELL_TEST_WRITER_PID, String(process.pid));",
                            "  const commit = (path, value) => { const pending = `${path}.pending`; const fd = openSync(pending, 'w'); writeFileSync(fd, value); fsyncSync(fd); closeSync(fd); renameSync(pending, path); };",
                            "  const write = () => { commit(`${process.env.PORTABLE_DEVSHELL_HOME}/config.json`, 'new-config'); commit(`${process.env.PORTABLE_DEVSHELL_TEST_EXTENSION_DATA}/host.json`, 'new-host'); commit(`${process.env.PORTABLE_DEVSHELL_HOME}/new-domain.json`, 'new-domain'); };",
                            "  process.on('SIGTERM', () => {});",
                            "  if (scenario !== 'early-TERM') write();",
                            "  appendFileSync(process.env.PORTABLE_DEVSHELL_TEST_RUNTIME_LOG, 'migration-ready\\n');",
                            "  writeFileSync(process.env.PORTABLE_DEVSHELL_TEST_READY, 'ready');",
                            "  if (scenario === 'success') { commit(`${process.env.PORTABLE_DEVSHELL_HOME}/audit.json`, 'new-audit'); process.exit(0); }",
                            "  if (scenario === 'failure') process.exit(23);",
                            "  setInterval(scenario === 'early-TERM' ? () => {} : write, 10);",
                            "  await new Promise(() => {});",
                            "}",
                            "const command =",
                        ].join("\n"),
                    ),
                );
                await enableMigrationPreflight(ws.app, true);
                await packFixture(ws.app, ws.release);

                let script = shPath;
                if (scenario === "launch-gap") {
                    script = resolve(ws.root, "installer-launch-gap.sh");
                    const source = await readScript(shPath);
                    await writeFile(
                        script,
                        source.replace("    migration_pid=$!", () =>
                            [
                                '    while [ ! -f "$PORTABLE_DEVSHELL_TEST_READY" ]; do sleep 0.01; done',
                                "    kill -TERM $$",
                                "    migration_pid=$!",
                            ].join("\n"),
                        ),
                    );
                }
                const installer = ws.trackChild(
                    spawn(shell, [script], {
                        cwd: ws.root,
                        env: { ...env, PORTABLE_DEVSHELL_TEST_RUNNING: "1" },
                        stdio: ["ignore", "pipe", "pipe"],
                    }),
                );
                let stdout = "";
                let stderr = "";
                installer.stdout.on("data", (data) => {
                    stdout += data;
                });
                installer.stderr.on("data", (data) => {
                    stderr += data;
                });
                const exited = new Promise((resolveExit, reject) => {
                    installer.once("error", reject);
                    installer.once("exit", (code, signal) => resolveExit({ code, signal }));
                });
                await waitForFixtureFile(readyFile);
                writerPid = Number(await readFile(writerPidFile, "utf8"));
                if (scenario !== "success" && scenario !== "failure") {
                    assert.equal(
                        await readFile(resolve(ws.devshellHome, "config.json"), "utf8"),
                        scenario === "early-TERM" ? "old-config" : "new-config",
                    );
                    assert.equal(
                        await readFile(resolve(ws.devshellHome, "audit.json"), "utf8"),
                        "old-audit",
                    );
                }
                if (
                    scenario.includes("-TERM") ||
                    scenario === "partial-HUP" ||
                    scenario === "partial-INT"
                ) {
                    installer.kill(`SIG${scenario.split("-")[1]}`);
                }
                const result = await Promise.race([
                    exited,
                    new Promise((_, reject) => {
                        const timer = setTimeout(
                            () => reject(new Error(`installer timeout\n${stdout}${stderr}`)),
                            15_000,
                        );
                        timer.unref();
                    }),
                ]);
                assert.equal(result.signal, null, `${stdout}${stderr}`);
                assert.equal(
                    result.code,
                    scenario === "success"
                        ? 0
                        : scenario === "launch-gap" || scenario === "failure"
                          ? 1
                          : { TERM: 143, HUP: 129, INT: 130 }[scenario.split("-")[1]],
                    `${stdout}${stderr}`,
                );
                const version = await readInstalledVersion(ws.installRoot);
                const events = await readLines(ws.runtimeLog);
                const snapshots = (await readdir(ws.installRoot)).filter((name) =>
                    name.startsWith(".persistent-backup-"),
                );
                if (scenario === "launch-gap") {
                    assert.equal(version, newVersion);
                    assert.equal(snapshots.length, 1);
                    assert.equal(
                        await readFile(
                            resolve(ws.installRoot, snapshots[0], "devshell", "config.json"),
                            "utf8",
                        ),
                        "old-config",
                    );
                    assert.deepEqual(events, ["stop", "migration-ready"]);
                    assert.match(stderr, /PID 尚未确认/u);
                    assert.equal(process.kill(writerPid, 0), true);
                } else {
                    const ok = scenario === "success";
                    assert.equal(version, ok ? newVersion : oldVersion);
                    assert.equal(
                        snapshots.length,
                        0,
                        "success and completed rollback must remove snapshots",
                    );
                    assert.equal(
                        await readFile(resolve(ws.devshellHome, "config.json"), "utf8"),
                        ok ? "new-config" : "old-config",
                    );
                    assert.equal(
                        await readFile(resolve(ws.extensionData, "host.json"), "utf8"),
                        ok ? "new-host" : "old-host",
                    );
                    assert.equal(
                        await readFile(resolve(ws.devshellHome, "audit.json"), "utf8"),
                        ok ? "new-audit" : "old-audit",
                    );
                    assert.equal(
                        await readFile(resolve(ws.devshellHome, "bin", workerAssetName()), "utf8"),
                        ok ? "new-worker\n" : "old-worker\n",
                    );
                    if (!ok) {
                        await assert.rejects(lstat(resolve(ws.devshellHome, "new-domain.json")), {
                            code: "ENOENT",
                        });
                        assert.equal(events[2], "old-start:writer-dead:old-config:old-host");
                        assert.deepEqual(events.slice(3), [
                            "start",
                            "instance:ready-local",
                            "instance:starting-ssh",
                            "instance:stale-local",
                        ]);
                        assert.throws(() => process.kill(writerPid, 0), { code: "ESRCH" });
                    }
                }
            } finally {
                if (!writerPid) {
                    try {
                        writerPid = Number(await readFile(writerPidFile, "utf8"));
                    } catch {
                        /* Already exited. */
                    }
                }
                if (writerPid) {
                    try {
                        process.kill(writerPid, "SIGKILL");
                    } catch {
                        /* Already exited. */
                    }
                }
            }
        },
        { devshellHomeName: "state" },
    );
}

async function verifyTransactionalRollback(windows, previousCommandBytes) {
    await withWorkspace(
        windows ? "windows-release-rollback-test" : "release-rollback-test",
        async (ws) => {
            const oldVersion = windows ? "9.8.7-old-windows" : "9.8.7-old";
            const brokenVersion = windows
                ? "9.8.8-broken-after-activation-windows"
                : "9.8.8-broken-after-activation";
            await writeTransactionalReleaseFixture({
                app: ws.app,
                release: ws.release,
                version: oldVersion,
                workerContent: "old-worker\n",
            });
            runInstaller(ws.environment, windows);

            const commandPath = resolve(ws.binDirectory, windows ? "devshell.cmd" : "devshell");
            if (previousCommandBytes !== undefined) {
                await writeFile(commandPath, previousCommandBytes);
            }
            const commandBefore = await readFile(commandPath);
            const workerAlias = resolve(ws.devshellHome, "bin", workerAssetName());
            const defaultAlias = resolve(
                ws.devshellHome,
                "bin",
                windows ? "devshell-worker.exe" : "devshell-worker",
            );
            assert.equal(await readFile(workerAlias, "utf8"), "old-worker\n");
            assert.equal(await readFile(defaultAlias, "utf8"), "old-worker\n");

            await writeTransactionalReleaseFixture({
                app: ws.app,
                failAfterActivation: true,
                release: ws.release,
                version: brokenVersion,
                workerContent: "new-worker\n",
            });
            const failed = runInstallerRaw(ws.environment, windows);
            assert.notEqual(failed.status, 0, `${failed.stdout}${failed.stderr}`);
            assert.equal(await readInstalledVersion(ws.installRoot), oldVersion);
            assert.deepEqual(await readFile(commandPath), commandBefore);
            assert.equal(await readFile(workerAlias, "utf8"), "old-worker\n");
            assert.equal(await readFile(defaultAlias, "utf8"), "old-worker\n");
        },
        { unicode: windows, windows },
    );
}

test("release installer restores Control and instances from a stable home cwd rather than an ephemeral launch directory", async () => {
    const psSource = await readScript(ps1Path);
    assert.match(psSource, /function Resolve-StableWorkingDirectory/u);
    assert.match(
        psSource,
        /function Restore-InstalledControl[\s\S]*?Push-Location -LiteralPath \$stableDirectory/u,
    );
    assert.match(
        psSource,
        /function Restore-InstalledInstances[\s\S]*?Push-Location -LiteralPath \$stableDirectory/u,
    );

    const windows = process.platform === "win32";
    await withWorkspace("release-stable-cwd-test", async (ws) => {
        const ephemeralLaunchDir = resolve(ws.root, "ephemeral-download-dir");
        const dataHome = resolve(ws.home, ".local", "share");
        const localAppData = resolve(ws.home, "AppData", "Local");
        const devshellHome = resolve(ws.home, ".devshell");
        for (const dir of [ws.home, ephemeralLaunchDir, dataHome, localAppData]) {
            await mkdir(dir, { recursive: true });
        }
        await writeTransactionalReleaseFixture({
            app: ws.app,
            release: ws.release,
            version: "1.3.0",
            workerContent: "old-worker\n",
        });
        const baseEnv = {
            ...process.env,
            HOME: ws.home,
            LOCALAPPDATA: localAppData,
            PORTABLE_DEVSHELL_BIN_DIR: ws.binDirectory,
            PORTABLE_DEVSHELL_HOME: devshellHome,
            PORTABLE_DEVSHELL_INSTALL_ROOT: ws.installRoot,
            PORTABLE_DEVSHELL_RELEASE_BASE_URL: pathToFileURL(`${ws.release}/`).href,
            USERPROFILE: ws.home,
            XDG_DATA_HOME: dataHome,
        };
        runInstaller(baseEnv, windows, ephemeralLaunchDir);
        ws.trackChild(
            await startFakeControl(
                windows
                    ? resolve(ws.installRoot, "current")
                    : resolve(ws.installRoot, "versions", "1.3.0"),
                devshellHome,
            ),
        );
        await writeTransactionalReleaseFixture({
            app: ws.app,
            recordCwd: true,
            release: ws.release,
            version: "1.3.1",
            workerContent: "new-worker\n",
        });
        runInstaller(
            {
                ...baseEnv,
                PORTABLE_DEVSHELL_TEST_LIVE_HOME: devshellHome,
                PORTABLE_DEVSHELL_TEST_RUNNING: "1",
                PORTABLE_DEVSHELL_TEST_RUNTIME_LOG: ws.runtimeLog,
            },
            windows,
            ephemeralLaunchDir,
        );
        const lines = (await readLines(ws.runtimeLog)).filter(Boolean);
        const startEntry = lines.find((line) => line.startsWith("start@"));
        const instanceEntry = lines.find((line) => line.startsWith("instance:ready-local@"));
        assert.ok(startEntry, `expected recorded start cwd in: ${lines.join(", ")}`);
        assert.ok(instanceEntry, `expected recorded instance start cwd in: ${lines.join(", ")}`);
        const canonicalHome = await realpath(ws.home);
        const canonicalEphemeral = await realpath(ephemeralLaunchDir);
        assert.equal(await realpath(startEntry.slice("start@".length)), canonicalHome);
        assert.equal(
            await realpath(instanceEntry.slice("instance:ready-local@".length)),
            canonicalHome,
        );
        assert.notEqual(await realpath(startEntry.slice("start@".length)), canonicalEphemeral);
    });
});
