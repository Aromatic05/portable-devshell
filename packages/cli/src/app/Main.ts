import { Fs } from "@portable-devshell/shared";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, parse } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

import type { JsonValue } from "@portable-devshell/shared";
import {
    CliParser,
    applyCommandPrefixes,
    extractCommandPrefixes,
    type CliParsedCommand,
} from "../command/Parse.js";
import { dispatchCliCommand, type CliOutputFormat } from "../command/Dispatch.js";
import { renderCliUsage } from "../command/Usage.js";
import type { CliLifecycleManagerLike } from "../command/control/server/Lifecycle.js";
import { createCliClients, negotiateCliControl, type CliClients } from "../transport/Client.js";
import { CliExitMapper, CliRenderError, cliExitCodes, renderCliError } from "./Failure.js";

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
    readonly #options: CliMainOptions;
    readonly #clients: CliClients;
    #localLifecycleClients?: CliClients;
    readonly #exitMapper = new CliExitMapper();
    readonly #parser = new CliParser();
    readonly #stdin: NodeJS.ReadableStream;
    readonly #stderr: { write(chunk: string): void };
    readonly #stdout: { write(chunk: string): void };

    constructor(options: CliMainOptions = {}) {
        this.#options = { ...options };
        this.#stdin = options.stdin ?? process.stdin;
        this.#stderr = options.stderr ?? process.stderr;
        this.#stdout = options.stdout ?? process.stdout;
        this.#clients =
            options.createCliClients?.() ??
            createCliClients({
                ...(options.controlToken === undefined
                    ? {}
                    : { controlToken: options.controlToken }),
                ...(options.controlUrl === undefined ? {} : { controlUrl: options.controlUrl }),
                xdgRuntimeDir: options.xdgRuntimeDir,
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
            const emitJson = (value: unknown) =>
                writeCliJson(this.#stdout, value, outputFormat === "jsonl");
            await dispatchCliCommand(resolved.command, {
                clients: this.#clients,
                controlNegotiated: resolved.controlNegotiated,
                followEventLimit: this.#options.followEventLimit,
                homeDirectory: this.#options.homeDirectory,
                outputFormat,
                remoteControl: this.#hasRemoteControlTarget(),
                stdin: this.#stdin,
                stderr: this.#stderr,
                stdout: this.#stdout,
                xdgRuntimeDir: this.#options.xdgRuntimeDir,
                lifecycle: async () => await this.#lifecycle(),
                lifecycleClients: () => this.#lifecycleClients(),
                migrate: async () => {
                    const { migrateControlState } = await import("@portable-devshell/control");
                    return await migrateControlState(
                        this.#options.homeDirectory === undefined
                            ? {}
                            : { homeDirectory: this.#options.homeDirectory },
                    );
                },
                negotiate: async () => await negotiateCliControl(this.#clients),
                readJson: async (source, label) =>
                    await readCliJsonSource(source, label, this.#stdin),
                requireStreamingOutput: (label) => {
                    if (outputFormat === "json")
                        throw CliRenderError.usage(
                            `${label} is streaming; use --output jsonl or text.`,
                        );
                    return this.#options.watchOutputSignal;
                },
                rootUsage: async () => await this.#rootUsage(resolved.controlNegotiated),
                setExitCode: (code) => {
                    exitCode = code;
                },
                startTui: async () => await this.#startTui(),
                update: async (version) => await this.#update(version),
                version: () => resolvePortableDevshellApplicationVersion(),
                writeJson: (value) => {
                    if (outputFormat === "jsonl" && Array.isArray(value)) {
                        for (const record of value) emitJson(record);
                        return;
                    }
                    emitJson(value);
                },
                writeRecords: (values, text) => {
                    if (outputFormat === "text") this.#stdout.write(text);
                    else if (outputFormat === "json") emitJson(values);
                    else for (const value of values) emitJson(value);
                },
                writeValue: (value, text) => {
                    if (outputFormat === "text") this.#stdout.write(text);
                    else emitJson(value);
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
            )
                this.#localLifecycleClients.close?.();
            this.#clients.close?.();
        }
    }

    #hasRemoteControlTarget(): boolean {
        const configuredUrl = this.#options.controlUrl ?? process.env.PORTABLE_DEVSHELL_CONTROL_URL;
        return configuredUrl !== undefined && configuredUrl.trim().length > 0;
    }

    #lifecycleClients(): CliClients {
        if (this.#localLifecycleClients !== undefined) return this.#localLifecycleClients;
        if (this.#options.createLocalLifecycleClients !== undefined) {
            return (this.#localLifecycleClients = this.#options.createLocalLifecycleClients());
        }
        if (this.#options.createCliClients !== undefined && !this.#hasRemoteControlTarget()) {
            return this.#clients;
        }
        return (this.#localLifecycleClients = createCliClients({
            controlUrl: "",
            xdgRuntimeDir: this.#options.xdgRuntimeDir,
        }));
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
        const parseFallback = (controlNegotiated: boolean) => ({
            command: this.#parser.parseNormalized(commandArgv, instance, asSpace),
            controlNegotiated,
        });
        const commandId = commandArgv[0];
        if (commandId === "help" && commandArgv.length >= 2) {
            const topic = commandArgv[1]!;
            if (
                topic === "help" ||
                topic === "--help" ||
                topic === "-h" ||
                builtinCliCommands.has(topic) ||
                !/^[a-z][a-z0-9-]*$/u.test(topic)
            ) {
                return parseFallback(false);
            }
            try {
                await negotiateCliControl(this.#clients);
                const commands = await this.#clients.cli.commands();
                const overlay = commands.find((candidate) => candidate.id === topic);
                if (overlay !== undefined) {
                    return {
                        command: applyCommandPrefixes(
                            {
                                args: ["help", ...commandArgv.slice(2)],
                                commandId: topic,
                                kind: "cli.command",
                            },
                            instance,
                            asSpace,
                        ),
                        controlNegotiated: true,
                    };
                }
                const suggestion = suggestCliCommand(
                    topic,
                    commands.map((candidate) => candidate.id),
                );
                if (suggestion !== undefined) {
                    throw CliRenderError.usage(
                        `Unknown help topic "${topic}". Did you mean "${suggestion}"?`,
                    );
                }
                throw CliRenderError.usage(`Unknown help topic "${topic}".`);
            } catch (error) {
                const errorCode =
                    typeof error === "object" && error !== null && "code" in error
                        ? (error as { code?: unknown }).code
                        : undefined;
                if (errorCode === "control.notRunning") {
                    const suggestion = suggestCliCommand(topic, []);
                    if (suggestion !== undefined) {
                        throw CliRenderError.usage(
                            `Unknown help topic "${topic}". Did you mean "${suggestion}"?`,
                        );
                    }
                    throw CliRenderError.usage(
                        `Unknown help topic "${topic}" (start Control to inspect installed extension commands).`,
                    );
                }
                throw error;
            }
        }
        if (
            commandId === undefined ||
            !/^[a-z][a-z0-9-]*$/u.test(commandId) ||
            localCliCommands.has(commandId) ||
            (builtinCliCommands.has(commandId) &&
                (commandArgv.at(-1) === "--help" ||
                    commandArgv.at(-1) === "-h" ||
                    commandArgv[1] === "help"))
        ) {
            return parseFallback(false);
        }
        try {
            await negotiateCliControl(this.#clients);
            const commands = await this.#clients.cli.commands();
            const overlay = commands.find((candidate) => candidate.id === commandId);
            if (overlay !== undefined) {
                if (instance !== undefined && overlay.instanceScoped !== true) {
                    throw CliRenderError.usage(
                        `Command "${commandId}" does not support the @<instance> prefix`,
                    );
                }
                return {
                    command: applyCommandPrefixes(
                        {
                            args: normalizeExtensionCommandArgs(commandArgv.slice(1)),
                            commandId,
                            kind: "cli.command",
                        },
                        instance,
                        asSpace,
                    ),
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
            return parseFallback(true);
        } catch (error) {
            const errorCode =
                typeof error === "object" && error !== null && "code" in error
                    ? (error as { code?: unknown }).code
                    : undefined;
            if (errorCode === "control.notRunning") {
                const suggestion = suggestCliCommand(commandId, []);
                if (suggestion !== undefined) {
                    throw CliRenderError.usage(
                        `Unknown command "${commandId}". Did you mean "${suggestion}"?`,
                    );
                }
                return parseFallback(false);
            }
            throw error;
        }
    }

    async #lifecycle(): Promise<CliLifecycleManagerLike> {
        if (this.#options.createLifecycleManager !== undefined)
            return await this.#options.createLifecycleManager();
        const [lifecycle, control, { cliBuiltinExtensionSources }] = await Promise.all([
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
            homeDirectory: this.#options.homeDirectory,
            xdgRuntimeDir: this.#options.xdgRuntimeDir,
        });
        const homeDirectory = this.#options.homeDirectory;
        return {
            logs: () => manager.logs(),
            start: async (options) =>
                hasCwdDependentNodeLoaderArgs(process.execArgv, process.env.NODE_OPTIONS)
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
        if (this.#options.runUpdate !== undefined) return await this.#options.runUpdate(version);
        await runSelfUpdate(version);
    }

    async #startTui(): Promise<void> {
        if (this.#options.runTui !== undefined) return await this.#options.runTui();
        const imported = (await import("@portable-devshell/tui")) as {
            runTui(options?: {
                controlToken?: string;
                controlUrl?: string;
                xdgRuntimeDir?: string;
            }): Promise<void>;
        };
        await imported.runTui({
            ...(this.#options.controlToken === undefined
                ? {}
                : { controlToken: this.#options.controlToken }),
            ...(this.#options.controlUrl === undefined
                ? {}
                : { controlUrl: this.#options.controlUrl }),
            xdgRuntimeDir: this.#options.xdgRuntimeDir,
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
        if (path.length === 0) throw CliRenderError.usage(`${label} file path is required after @`);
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
        // Preserve partial UTF-8 characters across binary chunks. Flush before already-decoded strings.
        text += typeof chunk === "string" ? decoder.end() + chunk : decoder.write(chunk);
    }
    return text + decoder.end();
}

const builtinCliCommands = new Set([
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
    "terminal",
    "tool",
    "tui",
    "update",
    "watch",
]);

const localCliCommands = new Set([
    "help",
    "doctor",
    "start",
    "stop",
    "restart",
    "status",
    "logs",
    "migrate",
    "update",
]);

function suggestCliCommand(
    command: string,
    extensionCommands: readonly string[],
): string | undefined {
    if (builtinCliCommands.has(command)) return undefined;
    let best: { command: string; distance: number } | undefined;
    for (const candidate of new Set([...builtinCliCommands, ...extensionCommands])) {
        const distance = editDistance(command, candidate);
        if (best === undefined || distance < best.distance) best = { command: candidate, distance };
    }
    const threshold = command.length <= 4 ? 1 : command.length <= 8 ? 2 : 3;
    return best !== undefined && best.distance <= threshold ? best.command : undefined;
}

function editDistance(left: string, right: string): number {
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
        const current = [leftIndex + 1];
        for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
            current.push(
                Math.min(
                    current[rightIndex]! + 1,
                    previous[rightIndex + 1]! + 1,
                    previous[rightIndex]! + (left[leftIndex] === right[rightIndex] ? 0 : 1),
                ),
            );
        }
        previous = current;
    }
    return previous[right.length] ?? left.length;
}

function normalizeExtensionCommandArgs(args: readonly string[]): string[] {
    if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) return ["help"];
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
    const takeOptionValue = (option: string, flag: string): string | undefined => {
        commandArgs.shift();
        return option.startsWith(`${flag}=`) ? option.slice(flag.length + 1) : commandArgs.shift();
    };
    while (commandArgs.length > 0) {
        const option = commandArgs[0]!;
        if (option === "--debug") {
            debug = true;
            verbose = true;
            commandArgs.shift();
        } else if (option === "--verbose") {
            verbose = true;
            commandArgs.shift();
        } else if (option === "--output" || option.startsWith("--output=")) {
            outputFormat = parseCliOutputFormat(takeOptionValue(option, "--output"));
        } else if (option === "--as" || option.startsWith("--as=")) {
            if (asSpace !== undefined)
                throw CliRenderError.usage("--as may only be specified once");
            const trimmed = takeOptionValue(option, "--as")?.trim();
            if (!trimmed || trimmed.startsWith("-"))
                throw CliRenderError.usage("Specify a non-empty value for --as.");
            asSpace = trimmed;
        } else {
            break;
        }
    }
    return {
        ...(asSpace === undefined ? {} : { asSpace }),
        commandArgs,
        debug,
        outputFormat,
        verbose,
    };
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

function resolvePortableDevshellApplicationVersion(startUrl = import.meta.url): string {
    let directory = dirname(fileURLToPath(startUrl));
    while (true) {
        const manifestPath = join(directory, "package.json");
        try {
            const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
                name?: unknown;
                version?: unknown;
            };
            if (manifest.name === "portable-devshell") {
                if (typeof manifest.version !== "string" || manifest.version.length === 0)
                    throw new Error(`Application package version is invalid: ${manifestPath}`);
                return manifest.version;
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        const parent = dirname(directory);
        if (parent === directory) break;
        directory = parent;
    }
    throw new Error("Cannot locate portable-devshell application package manifest.");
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
    const initialBase = explicitBase ?? releaseBaseForVersion(version, environment);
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
        throw new Error("Cannot pin the latest release before running the installer.");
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
            env: { ...environment, PORTABLE_DEVSHELL_RELEASE_BASE_URL: releaseBase },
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
        nonEmpty(environment.PORTABLE_DEVSHELL_RELEASE_REPOSITORY) ?? defaultReleaseRepository;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(repository))
        throw new Error(`Invalid release repository: ${repository}.`);
    if (version === undefined) return `https://github.com/${repository}/releases/latest/download/`;
    const tag = version.startsWith("v") ? version : `v${version}`;
    return `https://github.com/${repository}/releases/download/${tag}/`;
}

const releaseAssetUrl = (base: string, assetName: string): string =>
    new URL(assetName, base.endsWith("/") ? base : `${base}/`).href;

async function readUpdateAsset(
    source: string,
    assetName: string,
): Promise<{ bytes: Buffer; pinnedReleaseBase?: string }> {
    let current = new URL(source);
    let pinnedReleaseBase = pinnedReleaseBaseFromAsset(current, assetName);
    const wrap = (bytes: Buffer) => ({
        bytes,
        ...(pinnedReleaseBase === undefined ? {} : { pinnedReleaseBase }),
    });
    for (let redirects = 0; redirects <= maxUpdateRedirects; redirects += 1) {
        if (current.protocol === "file:") return wrap(await readFile(fileURLToPath(current)));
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
        if (!response.ok)
            throw new Error(`Failed to download ${assetName}: HTTP ${response.status}.`);
        return wrap(Buffer.from(await response.arrayBuffer()));
    }
    throw new Error(`Too many redirects while downloading ${assetName}.`);
}

function pinnedReleaseBaseFromAsset(url: URL, assetName: string): string | undefined {
    if (
        url.protocol !== "https:" ||
        url.hostname !== "github.com" ||
        !url.pathname.includes("/releases/download/") ||
        !url.pathname.endsWith(`/${assetName}`)
    ) {
        return undefined;
    }
    return new URL(".", url).href;
}

function verifyUpdateInstaller(installer: Buffer, checksum: Buffer, installerName: string): void {
    const expected = checksum.toString("utf8").trim().split(/\s+/u)[0]?.toLowerCase();
    if (expected === undefined || !/^[0-9a-f]{64}$/u.test(expected))
        throw new Error(`Invalid SHA-256 file for ${installerName}.`);
    if (createHash("sha256").update(installer).digest("hex") !== expected)
        throw new Error(`SHA-256 verification failed for ${installerName}.`);
}

const nonEmpty = (value: string | undefined): string | undefined => value?.trim() || undefined;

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
                /* Ignore if original cwd was removed. */
            }
        }
    }
}

function resolveStableControlWorkingDirectory(
    ControlPathHomeConstructor: new (homeDirectory?: string) => { readonly controlHomeDir: string },
    homeDirectory?: string,
): string {
    try {
        const controlHomeDir = new ControlPathHomeConstructor(homeDirectory).controlHomeDir;
        mkdirSync(controlHomeDir, { recursive: true });
        if (Fs.isDirectory(controlHomeDir)) return controlHomeDir;
    } catch {
        /* Fall back to an existing persistent directory below. */
    }
    return resolveStableFallbackWorkingDirectory(homeDirectory);
}

function resolveStableFallbackWorkingDirectory(homeDirectory?: string): string {
    let userHome: string | undefined;
    try {
        userHome = homedir() || undefined;
    } catch {
        userHome = undefined;
    }
    const root = parse(process.execPath).root || "/";
    return (
        [homeDirectory, userHome, root].find((c) => c !== undefined && Fs.isDirectory(c)) ?? root
    );
}

function hasCwdDependentNodeLoaderArgs(
    execArgv: readonly string[],
    nodeOptions: string | undefined,
): boolean {
    const isRelativeSpecifier = (s: string): boolean =>
        s.length > 0 && !isAbsolute(s) && !s.startsWith("file://") && !s.startsWith("data:");
    for (let index = 0; index < execArgv.length; index += 1) {
        const arg = execArgv[index]!;
        const inline = arg.match(/^--(?:import|loader)=(.*)$/u);
        if (inline !== null) {
            if (isRelativeSpecifier(inline[1]!)) return true;
        } else if (
            (arg === "--import" || arg === "--loader") &&
            execArgv[index + 1] !== undefined
        ) {
            if (isRelativeSpecifier(execArgv[index + 1]!)) return true;
            index += 1;
        }
    }
    if (typeof nodeOptions === "string" && nodeOptions.length > 0) {
        for (const match of nodeOptions.matchAll(
            /(?:^|\s)--(?:import|loader)(?:=|\s+)([^\s"']+)/gu,
        )) {
            if (match[1] !== undefined && isRelativeSpecifier(match[1])) return true;
        }
    }
    return false;
}
