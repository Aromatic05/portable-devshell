import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

import type { JsonValue } from "@portable-devshell/shared";
import {
    CliParser,
    applyAsSpace,
    applyInstancePrefix,
    extractCommandPrefixes,
    type CliParsedCommand,
} from "../command/Parse.js";
import {
    dispatchCliCommand,
    type CliOutputFormat,
} from "../command/Dispatch.js";
import { renderCliUsage } from "../command/Usage.js";
import type { CliLifecycleManagerLike } from "../command/control/server/Lifecycle.js";
import {
    createCliClients,
    negotiateCliControl,
    type CliClients,
} from "../transport/Client.js";
import {
    CliExitMapper,
    CliRenderError,
    cliExitCodes,
    renderCliError,
} from "./Failure.js";

export type { CliLifecycleManagerLike } from "../command/control/server/Lifecycle.js";

export interface CliMainOptions {
    createCliClients?: () => CliClients;
    createLocalLifecycleClients?: () => CliClients;
    controlToken?: string;
    controlUrl?: string;
    createLifecycleManager?: () => Promise<CliLifecycleManagerLike>;
    followEventLimit?: number;
    watchOutputSignal?: AbortSignal;
    homeDirectory?: string;
    runUpdate?: (version?: string) => Promise<void>;
    runTui?: () => Promise<void>;
    stdin?: NodeJS.ReadableStream;
    stderr?: { write(chunk: string): void };
    stdout?: { write(chunk: string): void };
    xdgRuntimeDir?: string;
}

export class CliMain {
    readonly #clients: CliClients;
    readonly #createLocalLifecycleClients?: () => CliClients;
    readonly #usesCustomCliClients: boolean;
    #localLifecycleClients?: CliClients;
    readonly #controlToken?: string;
    readonly #controlUrl?: string;
    readonly #createLifecycleManager?: () => Promise<CliLifecycleManagerLike>;
    readonly #exitMapper = new CliExitMapper();
    readonly #followEventLimit?: number;
    readonly #watchOutputSignal?: AbortSignal;
    readonly #parser = new CliParser();
    readonly #runUpdate?: (version?: string) => Promise<void>;
    readonly #runTui?: () => Promise<void>;
    readonly #stdin: NodeJS.ReadableStream;
    readonly #stderr: { write(chunk: string): void };
    readonly #stdout: { write(chunk: string): void };
    readonly #homeDirectory?: string;
    readonly #xdgRuntimeDir?: string;

    constructor(options: CliMainOptions = {}) {
        this.#controlToken = options.controlToken;
        this.#controlUrl = options.controlUrl;
        this.#createLifecycleManager = options.createLifecycleManager;
        this.#followEventLimit = options.followEventLimit;
        this.#watchOutputSignal = options.watchOutputSignal;
        this.#runUpdate = options.runUpdate;
        this.#runTui = options.runTui;
        this.#stdin = options.stdin ?? process.stdin;
        this.#stderr = options.stderr ?? process.stderr;
        this.#stdout = options.stdout ?? process.stdout;
        this.#homeDirectory = options.homeDirectory;
        this.#xdgRuntimeDir = options.xdgRuntimeDir;
        this.#createLocalLifecycleClients = options.createLocalLifecycleClients;
        this.#usesCustomCliClients = options.createCliClients !== undefined;
        this.#clients =
            options.createCliClients?.() ??
            createCliClients({
                ...(options.controlToken === undefined
                    ? {}
                    : { controlToken: options.controlToken }),
                ...(options.controlUrl === undefined
                    ? {}
                    : { controlUrl: options.controlUrl }),
                xdgRuntimeDir: this.#xdgRuntimeDir,
            });
    }

    async run(argv: readonly string[]): Promise<number> {
        let debug = false;
        let verbose = false;
        let exitCode: number = cliExitCodes.success;
        try {
            const global = splitGlobalFlags(argv);
            debug = global.debug;
            verbose = global.verbose;
            const { asSpace, commandArgs, outputFormat } = global;
            const resolved = await this.#resolve(commandArgs, asSpace);
            await dispatchCliCommand(resolved.command, {
                clients: this.#clients,
                controlNegotiated: resolved.controlNegotiated,
                followEventLimit: this.#followEventLimit,
                homeDirectory: this.#homeDirectory,
                outputFormat,
                stdin: this.#stdin,
                stderr: this.#stderr,
                stdout: this.#stdout,
                xdgRuntimeDir: this.#xdgRuntimeDir,
                lifecycle: async () => await this.#lifecycle(),
                lifecycleClients: () => this.#lifecycleClients(),
                migrate: async () => {
                    const { migrateControlState } = await import(
                        "@portable-devshell/control"
                    );
                    return await migrateControlState({
                        ...(this.#homeDirectory === undefined
                            ? {}
                            : { homeDirectory: this.#homeDirectory }),
                    });
                },
                negotiate: async () => await negotiateCliControl(this.#clients),
                readJson: async (source, label) =>
                    await readCliJsonSource(source, label, this.#stdin),
                requireStreamingOutput: (label) => {
                    if (outputFormat === "json")
                        throw CliRenderError.usage(
                            `${label} is streaming; use --output jsonl or text.`,
                        );
                    return this.#watchOutputSignal;
                },
                rootUsage: async () =>
                    await this.#rootUsage(resolved.controlNegotiated),
                setExitCode: (code) => {
                    exitCode = code;
                },
                startTui: async () => await this.#startTui(),
                update: async (version) => await this.#update(version),
                version: () => resolvePortableDevshellApplicationVersion(),
                writeJson: (value) => {
                    if (outputFormat === "jsonl" && Array.isArray(value)) {
                        for (const record of value)
                            writeCliJson(this.#stdout, record, true);
                        return;
                    }
                    writeCliJson(this.#stdout, value, outputFormat === "jsonl");
                },
                writeRecords: (values, text) => {
                    if (outputFormat === "text") {
                        this.#stdout.write(text);
                        return;
                    }
                    if (outputFormat === "json") {
                        writeCliJson(this.#stdout, values, false);
                        return;
                    }
                    for (const value of values)
                        writeCliJson(this.#stdout, value, true);
                },
                writeValue: (value, text) => {
                    if (outputFormat === "text") this.#stdout.write(text);
                    else
                        writeCliJson(
                            this.#stdout,
                            value,
                            outputFormat === "jsonl",
                        );
                },
            });
            return exitCode;
        } catch (error) {
            this.#stderr.write(renderCliError(error, { debug, verbose }));
            return this.#exitMapper.map(error);
        } finally {
            if (
                this.#localLifecycleClients !== undefined &&
                this.#localLifecycleClients !== this.#clients
            ) {
                this.#localLifecycleClients.close?.();
            }
            this.#clients.close?.();
        }
    }

    #hasRemoteControlTarget(): boolean {
        const configuredUrl =
            this.#controlUrl ?? process.env.PORTABLE_DEVSHELL_CONTROL_URL;
        return configuredUrl !== undefined && configuredUrl.trim().length > 0;
    }

    #lifecycleClients(): CliClients {
        if (this.#localLifecycleClients !== undefined) {
            return this.#localLifecycleClients;
        }
        if (this.#createLocalLifecycleClients !== undefined) {
            this.#localLifecycleClients = this.#createLocalLifecycleClients();
            return this.#localLifecycleClients;
        }
        if (this.#usesCustomCliClients && !this.#hasRemoteControlTarget()) {
            return this.#clients;
        }
        this.#localLifecycleClients = createCliClients({
            controlUrl: "",
            xdgRuntimeDir: this.#xdgRuntimeDir,
        });
        return this.#localLifecycleClients;
    }

    async #resolve(
        argv: readonly string[],
        leadingAsSpace?: string,
    ): Promise<{ command: CliParsedCommand; controlNegotiated: boolean }> {
        const {
            argv: commandArgv,
            asSpace: prefixAsSpace,
            instance,
        } = extractCommandPrefixes(argv);
        if (leadingAsSpace !== undefined && prefixAsSpace !== undefined) {
            throw CliRenderError.usage("--as may only be specified once");
        }
        const asSpace = leadingAsSpace ?? prefixAsSpace;
        if (asSpace !== undefined && commandArgv.length === 0) {
            throw CliRenderError.usage("Usage: devshell --as <space|ctx> <command...>");
        }
        const commandId = commandArgv[0];
        if (commandId === undefined || !/^[a-z][a-z0-9-]*$/u.test(commandId)) {
            return {
                command: this.#parser.parseNormalized(commandArgv, instance, asSpace),
                controlNegotiated: false,
            };
        }
        if (
            (localCliCommands as readonly string[]).includes(commandId) ||
            ((builtinCliCommands as readonly string[]).includes(commandId) &&
                (commandArgv.at(-1) === "--help" ||
                    commandArgv.at(-1) === "-h" ||
                    commandArgv[1] === "help"))
        ) {
            return {
                command: this.#parser.parseNormalized(commandArgv, instance, asSpace),
                controlNegotiated: false,
            };
        }
        try {
            await negotiateCliControl(this.#clients);
            const commands = await this.#clients.cli.commands();
            const overlay = commands.find(
                (candidate) => candidate.id === commandId,
            );
            if (overlay !== undefined) {
                if (instance !== undefined && overlay.instanceScoped !== true) {
                    throw CliRenderError.usage(
                        `Command "${commandId}" does not support the @<instance> prefix`,
                    );
                }
                let parsedOverlay: CliParsedCommand = {
                    args: normalizeExtensionCommandArgs(commandArgv.slice(1)),
                    commandId,
                    kind: "cli.command",
                };
                if (instance !== undefined) {
                    parsedOverlay = applyInstancePrefix(parsedOverlay, instance);
                }
                if (asSpace !== undefined) {
                    parsedOverlay = applyAsSpace(parsedOverlay, asSpace);
                }
                return {
                    command: parsedOverlay,
                    controlNegotiated: true,
                };
            }
            const suggestion = suggestCliCommand(
                commandId,
                commands.map((candidate) => candidate.id),
            );
            if (suggestion !== undefined) {
                throw CliRenderError.usage(
                    `Unknown command "${commandId}". Did you mean "${suggestion}"?`,
                );
            }
            return {
                command: this.#parser.parseNormalized(commandArgv, instance, asSpace),
                controlNegotiated: true,
            };
        } catch (error) {
            if (
                (error instanceof CliRenderError &&
                    error.code === "control.notRunning") ||
                (typeof error === "object" &&
                    error !== null &&
                    "code" in error &&
                    error.code === "control.notRunning")
            ) {
                return {
                    command: this.#parser.parseNormalized(
                        commandArgv,
                        instance,
                        asSpace,
                    ),
                    controlNegotiated: false,
                };
            }
            throw error;
        }
    }

    async #lifecycle(): Promise<CliLifecycleManagerLike> {
        if (this.#createLifecycleManager !== undefined)
            return await this.#createLifecycleManager();
        const [lifecycle, control, { cliBuiltinExtensionSources }] =
            await Promise.all([
                import("@portable-devshell/shared"),
                import("@portable-devshell/control"),
                import("../command/extension/Builtin.js"),
            ]);
        const manager = new lifecycle.ControlLifecycleManager({
            daemonModulePath: control.controlDaemonModulePath(),
            env: {
                [control.CONTROL_BUILTIN_EXTENSION_SOURCES_ENV]: JSON.stringify(
                    cliBuiltinExtensionSources(),
                ),
            },
            homeDirectory: this.#homeDirectory,
            xdgRuntimeDir: this.#xdgRuntimeDir,
        });
        const homeDirectory = this.#homeDirectory;
        return {
            logs: () => manager.logs(),
            start: async (options) =>
                hasCwdDependentNodeLoaderArgs(
                    process.execArgv,
                    process.env.NODE_OPTIONS,
                )
                    ? await manager.start(options)
                    : await withStableWorkingDirectory(
                          () =>
                              resolveStableControlWorkingDirectory(
                                  lifecycle.ControlPathHome,
                                  homeDirectory,
                              ),
                          async () => await manager.start(options),
                      ),
            status: (options) => manager.status(options),
            stop: () => manager.stop(),
        };
    }

    async #rootUsage(controlNegotiated: boolean): Promise<string> {
        try {
            if (!controlNegotiated) await negotiateCliControl(this.#clients);
            return renderCliUsage(await this.#clients.cli.commands());
        } catch {
            return renderCliUsage();
        }
    }

    async #update(version?: string): Promise<void> {
        if (this.#runUpdate !== undefined) {
            await this.#runUpdate(version);
            return;
        }
        await runSelfUpdate(version);
    }

    async #startTui(): Promise<void> {
        if (this.#runTui !== undefined) {
            await this.#runTui();
            return;
        }
        const imported = (await import("@portable-devshell/tui")) as {
            runTui(options?: {
                controlToken?: string;
                controlUrl?: string;
                xdgRuntimeDir?: string;
            }): Promise<void>;
        };
        await imported.runTui({
            ...(this.#controlToken === undefined
                ? {}
                : { controlToken: this.#controlToken }),
            ...(this.#controlUrl === undefined
                ? {}
                : { controlUrl: this.#controlUrl }),
            xdgRuntimeDir: this.#xdgRuntimeDir,
        });
    }
}

async function readCliJsonSource(
    source: string,
    label: string,
    stdin: NodeJS.ReadableStream,
): Promise<JsonValue> {
    let text = source;
    if (source === "-") {
        text = await readCliStdin(stdin);
    } else if (source.startsWith("@")) {
        const path = source.slice(1);
        if (path.length === 0)
            throw CliRenderError.usage(
                `${label} file path is required after @`,
            );
        try {
            text = await readFile(path, "utf8");
        } catch (error) {
            throw CliRenderError.usage(
                `Could not read ${label} from ${path}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    try {
        return JSON.parse(text) as JsonValue;
    } catch {
        throw CliRenderError.usage(`${label} must be valid JSON`);
    }
}

async function readCliStdin(stdin: NodeJS.ReadableStream): Promise<string> {
    const decoder = new StringDecoder("utf8");
    let text = "";
    for await (const chunk of stdin as AsyncIterable<string | Buffer>) {
        // Preserve partial UTF-8 characters across binary chunks. Flush before
        // already-decoded strings so a partial character cannot cross them.
        if (typeof chunk === "string") text += decoder.end() + chunk;
        else text += decoder.write(chunk);
    }
    return text + decoder.end();
}

const builtinCliCommands = [
    "approval",
    "auth",
    "code",
    "config",
    "context",
    "debug",
    "doctor",
    "extension",
    "help",
    "init",
    "instance",
    "logs",
    "migrate",
    "mobile",
    "oauth",
    "overview",
    "restart",
    "start",
    "status",
    "stop",
    "tool",
    "tui",
    "update",
    "watch",
] as const;

const localCliCommands = [
    "help",
    "doctor",
    "start",
    "stop",
    "restart",
    "status",
    "logs",
    "migrate",
    "update",
] as const;

function suggestCliCommand(
    command: string,
    extensionCommands: readonly string[],
): string | undefined {
    if ((builtinCliCommands as readonly string[]).includes(command))
        return undefined;
    const candidates = [...builtinCliCommands, ...extensionCommands].filter(
        (candidate, index, values) => values.indexOf(candidate) === index,
    );
    let best: { command: string; distance: number } | undefined;
    for (const candidate of candidates) {
        const distance = editDistance(command, candidate);
        if (best === undefined || distance < best.distance)
            best = { command: candidate, distance };
    }
    const threshold = command.length <= 4 ? 1 : command.length <= 8 ? 2 : 3;
    return best !== undefined && best.distance <= threshold
        ? best.command
        : undefined;
}

function editDistance(left: string, right: string): number {
    let previous = Array.from(
        { length: right.length + 1 },
        (_, index) => index,
    );
    for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
        const current = [leftIndex + 1];
        for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
            current.push(
                Math.min(
                    current[rightIndex]! + 1,
                    previous[rightIndex + 1]! + 1,
                    previous[rightIndex]! +
                        (left[leftIndex] === right[rightIndex] ? 0 : 1),
                ),
            );
        }
        previous = current;
    }
    return previous[right.length] ?? left.length;
}

function normalizeExtensionCommandArgs(args: readonly string[]): string[] {
    const trailing = args.at(-1);
    if (trailing === "--help" || trailing === "-h") return ["help"];
    return [...args];
}

function splitGlobalFlags(argv: readonly string[]): {
    asSpace?: string;
    commandArgs: string[];
    debug: boolean;
    outputFormat: CliOutputFormat;
    verbose: boolean;
} {
    const commandArgs = [...argv];
    let asSpace: string | undefined;
    let debug = false;
    let outputFormat: CliOutputFormat = "text";
    let verbose = false;
    while (true) {
        const option = commandArgs[0];
        if (option === "--debug") {
            debug = true;
            verbose = true;
            commandArgs.shift();
            continue;
        }
        if (option === "--verbose") {
            verbose = true;
            commandArgs.shift();
            continue;
        }
        if (option === "--output") {
            commandArgs.shift();
            outputFormat = parseCliOutputFormat(commandArgs.shift());
            continue;
        }
        if (option?.startsWith("--output=") === true) {
            commandArgs.shift();
            outputFormat = parseCliOutputFormat(
                option.slice("--output=".length),
            );
            continue;
        }
        if (option === "--as") {
            if (asSpace !== undefined) {
                throw CliRenderError.usage("--as may only be specified once");
            }
            commandArgs.shift();
            asSpace = parseCliAsSpace(commandArgs.shift());
            continue;
        }
        if (option?.startsWith("--as=") === true) {
            if (asSpace !== undefined) {
                throw CliRenderError.usage("--as may only be specified once");
            }
            commandArgs.shift();
            asSpace = parseCliAsSpace(option.slice("--as=".length));
            continue;
        }
        break;
    }
    return {
        ...(asSpace === undefined ? {} : { asSpace }),
        commandArgs,
        debug,
        outputFormat,
        verbose,
    };
}

function parseCliAsSpace(value: string | undefined): string {
    const trimmed = value?.trim();
    if (!trimmed || trimmed.startsWith("-")) {
        throw CliRenderError.usage("Specify a non-empty value for --as.");
    }
    return trimmed;
}

function parseCliOutputFormat(value: string | undefined): CliOutputFormat {
    if (value === "text" || value === "json" || value === "jsonl") return value;
    throw CliRenderError.usage("--output requires one of: text, json, jsonl");
}

function writeCliJson(
    output: { write(chunk: string): void },
    value: unknown,
    compact: boolean,
): void {
    output.write(`${JSON.stringify(value, null, compact ? undefined : 2)}\n`);
}

function resolvePortableDevshellApplicationVersion(
    startUrl = import.meta.url,
): string {
    let directory = dirname(fileURLToPath(startUrl));
    while (true) {
        const manifestPath = join(directory, "package.json");
        try {
            const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
                name?: unknown;
                version?: unknown;
            };
            if (manifest.name === "portable-devshell") {
                if (
                    typeof manifest.version !== "string" ||
                    manifest.version.length === 0
                )
                    throw new Error(
                        `Application package version is invalid: ${manifestPath}`,
                    );
                return manifest.version;
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const parent = dirname(directory);
        if (parent === directory) break;
        directory = parent;
    }
    throw new Error(
        "Cannot locate portable-devshell application package manifest.",
    );
}

const defaultReleaseRepository = "Aromatic05/portable-devshell";
const maxUpdateRedirects = 8;

async function runSelfUpdate(
    version?: string,
    environment: NodeJS.ProcessEnv = process.env,
): Promise<void> {
    const installerName =
        process.platform === "win32"
            ? "install-release.ps1"
            : process.platform === "linux" || process.platform === "darwin"
              ? "install-release.sh"
              : undefined;
    if (installerName === undefined)
        throw new Error(`Self-update is not supported on ${process.platform}.`);

    const explicitBase = nonEmpty(environment.PORTABLE_DEVSHELL_RELEASE_BASE_URL);
    const initialBase =
        explicitBase ?? releaseBaseForVersion(version, environment);
    const installer = await readUpdateAsset(
        releaseAssetUrl(initialBase, installerName),
        installerName,
    );
    const releaseBase =
        explicitBase ??
        (version === undefined
            ? installer.pinnedReleaseBase
            : releaseBaseForVersion(version, environment));
    if (releaseBase === undefined) {
        throw new Error(
            "Cannot pin the latest release before running the installer.",
        );
    }

    const checksum = await readUpdateAsset(
        releaseAssetUrl(releaseBase, `${installerName}.sha256`),
        `${installerName}.sha256`,
    );
    verifyUpdateInstaller(installer.bytes, checksum.bytes, installerName);

    const temporary = await mkdtemp(join(tmpdir(), "portable-devshell-update-"));
    const installerPath = join(temporary, installerName);
    try {
        await writeFile(installerPath, installer.bytes, { mode: 0o600 });
        const command = process.platform === "win32" ? "powershell.exe" : "sh";
        const args =
            process.platform === "win32"
                ? [
                      "-NoProfile",
                      "-NonInteractive",
                      "-ExecutionPolicy",
                      "Bypass",
                      "-File",
                      installerPath,
                  ]
                : [installerPath];
        const result = spawnSync(command, args, {
            cwd: resolveStableFallbackWorkingDirectory(),
            env: {
                ...environment,
                PORTABLE_DEVSHELL_RELEASE_BASE_URL: releaseBase,
            },
            stdio: "inherit",
        });
        if (result.error !== undefined) throw result.error;
        if (result.status !== 0) {
            throw new Error(
                `DevShell release installer failed with exit code ${result.status ?? "unknown"}.`,
            );
        }
    } finally {
        await rm(temporary, { force: true, recursive: true });
    }
}

function releaseBaseForVersion(
    version: string | undefined,
    environment: NodeJS.ProcessEnv,
): string {
    const repository =
        nonEmpty(environment.PORTABLE_DEVSHELL_RELEASE_REPOSITORY) ??
        defaultReleaseRepository;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository))
        throw new Error(`Invalid release repository: ${repository}.`);
    if (version === undefined)
        return `https://github.com/${repository}/releases/latest/download/`;
    const tag = version.startsWith("v") ? version : `v${version}`;
    return `https://github.com/${repository}/releases/download/${tag}/`;
}

function releaseAssetUrl(base: string, assetName: string): string {
    return new URL(assetName, base.endsWith("/") ? base : `${base}/`).href;
}

async function readUpdateAsset(
    source: string,
    assetName: string,
): Promise<{
    bytes: Buffer;
    pinnedReleaseBase?: string;
}> {
    let current = new URL(source);
    let pinnedReleaseBase = pinnedReleaseBaseFromAsset(current, assetName);
    for (let redirects = 0; redirects <= maxUpdateRedirects; redirects += 1) {
        if (current.protocol === "file:") {
            return {
                bytes: await readFile(fileURLToPath(current)),
                ...(pinnedReleaseBase === undefined ? {} : { pinnedReleaseBase }),
            };
        }
        if (current.protocol !== "https:" && current.protocol !== "http:")
            throw new Error(`Unsupported update URL protocol: ${current.protocol}`);

        const response = await fetch(current, { redirect: "manual" });
        if (response.status >= 300 && response.status < 400) {
            const location = response.headers.get("location");
            if (location === null)
                throw new Error(`Update redirect from ${current.href} has no location.`);
            await response.body?.cancel();
            current = new URL(location, current);
            pinnedReleaseBase ??= pinnedReleaseBaseFromAsset(current, assetName);
            continue;
        }
        if (!response.ok) {
            throw new Error(
                `Failed to download ${assetName}: HTTP ${response.status}.`,
            );
        }
        return {
            bytes: Buffer.from(await response.arrayBuffer()),
            ...(pinnedReleaseBase === undefined ? {} : { pinnedReleaseBase }),
        };
    }
    throw new Error(`Too many redirects while downloading ${assetName}.`);
}

function pinnedReleaseBaseFromAsset(
    url: URL,
    assetName: string,
): string | undefined {
    if (
        url.protocol !== "https:" ||
        url.hostname !== "github.com" ||
        !url.pathname.includes("/releases/download/") ||
        !url.pathname.endsWith(`/${assetName}`)
    )
        return undefined;
    return new URL(".", url).href;
}

function verifyUpdateInstaller(
    installer: Buffer,
    checksum: Buffer,
    installerName: string,
): void {
    const expected = checksum.toString("utf8").trim().split(/\s+/u)[0]?.toLowerCase();
    if (expected === undefined || !/^[0-9a-f]{64}$/u.test(expected))
        throw new Error(`Invalid SHA-256 file for ${installerName}.`);
    const actual = createHash("sha256").update(installer).digest("hex");
    if (actual !== expected)
        throw new Error(`SHA-256 verification failed for ${installerName}.`);
}

function nonEmpty(value: string | undefined): string | undefined {
    const normalized = value?.trim();
    return normalized === undefined || normalized.length === 0
        ? undefined
        : normalized;
}

async function withStableWorkingDirectory<T>(
    resolveDirectory: () => string,
    operation: () => Promise<T>,
): Promise<T> {
    let previousCwd: string | undefined;
    try {
        previousCwd = process.cwd();
    } catch {
        previousCwd = undefined;
    }
    const stableDirectory = resolveDirectory();
    let changed = false;
    try {
        process.chdir(stableDirectory);
        changed = true;
    } catch {
        changed = false;
    }
    try {
        return await operation();
    } finally {
        if (changed && previousCwd !== undefined && previousCwd !== stableDirectory) {
            try {
                process.chdir(previousCwd);
            } catch {
                // Ignore if the caller's original working directory was removed.
            }
        }
    }
}

function resolveStableControlWorkingDirectory(
    ControlPathHomeConstructor: new (homeDirectory?: string) => {
        readonly controlHomeDir: string;
    },
    homeDirectory?: string,
): string {
    try {
        const controlHomeDir = new ControlPathHomeConstructor(homeDirectory)
            .controlHomeDir;
        mkdirSync(controlHomeDir, { recursive: true });
        if (isExistingDirectory(controlHomeDir)) return controlHomeDir;
    } catch {
        // Fall back to an existing persistent directory below.
    }
    return resolveStableFallbackWorkingDirectory(homeDirectory);
}

function resolveStableFallbackWorkingDirectory(homeDirectory?: string): string {
    let userHome: string | undefined;
    try {
        const home = homedir();
        userHome = home.length > 0 ? home : undefined;
    } catch {
        userHome = undefined;
    }
    const root = parse(process.execPath).root || "/";
    for (const candidate of [homeDirectory, userHome, root]) {
        if (candidate !== undefined && isExistingDirectory(candidate)) {
            return candidate;
        }
    }
    return root;
}

function isExistingDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

function hasCwdDependentNodeLoaderArgs(
    execArgv: readonly string[],
    nodeOptions: string | undefined,
): boolean {
    const isCwdDependentSpecifier = (specifier: string): boolean =>
        specifier.length > 0 &&
        !isAbsolute(specifier) &&
        !specifier.startsWith("file://") &&
        !specifier.startsWith("data:");
    for (let index = 0; index < execArgv.length; index += 1) {
        const arg = execArgv[index]!;
        if (
            (arg === "--import" || arg === "--loader") &&
            execArgv[index + 1] !== undefined
        ) {
            if (isCwdDependentSpecifier(execArgv[index + 1]!)) return true;
            index += 1;
        } else if (arg.startsWith("--import=")) {
            if (isCwdDependentSpecifier(arg.slice("--import=".length))) {
                return true;
            }
        } else if (arg.startsWith("--loader=")) {
            if (isCwdDependentSpecifier(arg.slice("--loader=".length))) {
                return true;
            }
        }
    }
    if (typeof nodeOptions === "string" && nodeOptions.length > 0) {
        const matches = nodeOptions.matchAll(
            /(?:^|\s)--(?:import|loader)(?:=|\s+)([^\s"']+)/gu,
        );
        for (const match of matches) {
            if (match[1] !== undefined && isCwdDependentSpecifier(match[1])) {
                return true;
            }
        }
    }
    return false;
}
