import { access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
    findOfficialExtension,
    OFFICIAL_EXTENSION_CATALOG,
    type ExtensionRuntimeRecord,
    type OfficialExtensionCatalogEntry,
} from "@portable-devshell/shared";

import { CliRenderError } from "../../app/Failure.js";
import type { CliDispatchContext } from "../Dispatch.js";
import { readCommandLine } from "../Input.js";
import type { CliParsedCommand } from "../Parse.js";
import {
    downloadOfficialExtensionArtifacts,
    prepareBrowserRuntimeStage,
    releaseUrlOptionsFromEnv,
    resolveInstalledExtensionCodeDirectory,
    type ReleaseFetchLike,
} from "./Download.js";
import {
    buildExtensionCatalogRows,
    renderExtensionCatalog,
    renderExtensionInspect,
    renderExtensionInstallOutcome,
    renderExtensionLifecycleAction,
    renderExtensionList,
    renderExtensionRemoveResult,
    renderExtensionUsage,
    type ExtensionInstallOutcome,
} from "./Render.js";

function parseSubcommandArgs(
    subcommand: string,
    argv: readonly string[],
    options: Record<string, { short?: string; type: "boolean" | "string" }>,
): { positionals: string[]; values: Record<string, boolean | string | undefined> } {
    try {
        const parsed = parseArgs({
            allowPositionals: true,
            args: [...argv],
            options,
            strict: true,
        });
        return {
            positionals: parsed.positionals,
            values: parsed.values as Record<string, boolean | string | undefined>,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const unknownMatch = /^Unknown option '([^']+)'/u.exec(message);
        if (unknownMatch !== null) {
            throw CliRenderError.usage(
                `Unknown extension ${subcommand} option: ${unknownMatch[1]}`,
            );
        }
        throw CliRenderError.usage(message);
    }
}

export function parseExtensionCommand(
    argv: readonly string[],
): CliParsedCommand {
    if (argv.length === 0) return { kind: "extension.help" };
    if (argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h")
        return expectNoExtra(argv, { kind: "extension.help" });
    const subcommand = argv[0];
    const rest = argv.slice(1);
    switch (subcommand) {
        case "catalog": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                help: { short: "h", type: "boolean" },
                json: { type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length > 0)
                throw CliRenderError.usage(
                    "extension catalog accepts only [--json]",
                );
            return {
                json: parsed.values.json === true,
                kind: "extension.catalog",
            };
        }
        case "list": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                help: { short: "h", type: "boolean" },
                json: { type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length > 0)
                throw CliRenderError.usage("extension list accepts only [--json]");
            return { json: parsed.values.json === true, kind: "extension.list" };
        }
        case "install":
        case "update": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                help: { short: "h", type: "boolean" },
                instance: { short: "i", type: "string" },
                "no-runtime": { type: "boolean" },
                "prepare-runtime": { type: "boolean" },
                version: { type: "string" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            const targetInstance =
                typeof parsed.values.instance === "string"
                    ? parsed.values.instance.trim()
                    : undefined;
            if (parsed.values.instance !== undefined && !targetInstance) {
                throw CliRenderError.usage("Specify a non-empty value for --instance.");
            }
            const targetVersion =
                typeof parsed.values.version === "string"
                    ? parsed.values.version.trim()
                    : undefined;
            if (parsed.values.version !== undefined && !targetVersion) {
                throw CliRenderError.usage("Specify a non-empty value for --version.");
            }
            if (subcommand === "update" && parsed.positionals.length === 0) {
                return {
                    ...(targetInstance === undefined ? {} : { instance: targetInstance }),
                    kind: "extension.updateAll",
                    ...(parsed.values["no-runtime"] === true ? { noRuntime: true } : {}),
                    ...(parsed.values["prepare-runtime"] === true
                        ? { prepareRuntime: true }
                        : {}),
                    ...(targetVersion === undefined ? {} : { version: targetVersion }),
                };
            }
            if (parsed.positionals.length !== 1)
                throw CliRenderError.usage(
                    `extension ${subcommand} requires <name|bundle|product-dir> [--version <tag>] [--instance <name>] [--no-runtime] [--prepare-runtime]`,
                );
            return {
                ...(targetInstance === undefined ? {} : { instance: targetInstance }),
                kind: "extension.install",
                ...(parsed.values["no-runtime"] === true ? { noRuntime: true } : {}),
                ...(parsed.values["prepare-runtime"] === true
                    ? { prepareRuntime: true }
                    : {}),
                source: required(
                    parsed.positionals[0],
                    `extension ${subcommand} source is required`,
                ),
                ...(targetVersion === undefined ? {} : { version: targetVersion }),
            };
        }
        case "remove": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                help: { short: "h", type: "boolean" },
                purge: { type: "boolean" },
                yes: { short: "y", type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length !== 1)
                throw CliRenderError.usage(
                    "extension remove requires <extensionId> [--purge] [--yes]",
                );
            return {
                extensionId: extensionId(parsed.positionals[0]),
                kind: "extension.remove",
                purge: parsed.values.purge === true,
                ...(parsed.values.yes === true ? { yes: true } : {}),
            };
        }
        case "inspect": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                help: { short: "h", type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length !== 1)
                throw CliRenderError.usage(
                    "extension inspect requires <extensionId>",
                );
            return {
                extensionId: extensionId(parsed.positionals[0]),
                kind: "extension.inspect",
            };
        }
        case "disable": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                cascade: { type: "boolean" },
                help: { short: "h", type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length !== 1)
                throw CliRenderError.usage(
                    "extension disable requires <extensionId> [--cascade]",
                );
            return {
                ...(parsed.values.cascade === true ? { cascade: true } : {}),
                extensionId: extensionId(parsed.positionals[0]),
                kind: "extension.disable",
            };
        }
        case "enable":
        case "reload": {
            const parsed = parseSubcommandArgs(subcommand, rest, {
                help: { short: "h", type: "boolean" },
            });
            if (parsed.values.help === true) return { kind: "extension.help" };
            if (parsed.positionals.length !== 1)
                throw CliRenderError.usage(
                    `extension ${subcommand} requires <extensionId>`,
                );
            return {
                extensionId: extensionId(parsed.positionals[0]),
                kind: `extension.${subcommand}`,
            } as CliParsedCommand;
        }
        default:
            throw CliRenderError.usage(
                `Unknown extension command: ${subcommand ?? ""}`.trim(),
            );
    }
}

export function parseExtensionCliCommand(
    argv: readonly string[],
): CliParsedCommand {
    return {
        args: [...argv.slice(1)],
        commandId: cliCommandId(argv[0]),
        kind: "cli.command",
    };
}

export interface ExecuteExtensionCommandOptions {
    readonly fetchImpl?: ReleaseFetchLike;
    readonly prepareBrowserRuntime?: typeof prepareBrowserRuntimeStage;
}

export async function executeExtensionCommand(
    command: CliParsedCommand,
    context: CliDispatchContext,
    options: ExecuteExtensionCommandOptions = {},
): Promise<boolean> {
    switch (command.kind) {
        case "extension.help":
            context.stdout.write(`${renderExtensionUsage()}\n`);
            return true;
        case "extension.catalog": {
            const records = await context.clients.extension.list();
            const rows = buildExtensionCatalogRows(records);
            if (command.json) context.writeJson(rows);
            else context.writeRecords(rows, renderExtensionCatalog(records));
            return true;
        }
        case "extension.list": {
            const records = await context.clients.extension.list();
            if (command.json) context.writeJson(records);
            else context.writeRecords(records, renderExtensionList(records));
            return true;
        }
        case "extension.install": {
            const outcome = await performExtensionInstall(
                {
                    instance: command.instance,
                    noRuntime: command.noRuntime,
                    prepareRuntime: command.prepareRuntime,
                    source: command.source,
                    version: command.version,
                },
                context,
                options,
            );
            const jsonPayload =
                outcome.runtimeInstall === undefined
                    ? outcome.record
                    : {
                          ...outcome.record,
                          runtimeInstall: outcome.runtimeInstall,
                      };
            context.writeValue(
                jsonPayload,
                renderExtensionInstallOutcome(outcome, "Installed"),
            );
            return true;
        }
        case "extension.updateAll": {
            const installed = await context.clients.extension.list();
            const officialInstalled = installed
                .map((record) => findOfficialExtension(record.id))
                .filter(
                    (entry): entry is OfficialExtensionCatalogEntry =>
                        entry !== undefined,
                );
            if (officialInstalled.length === 0) {
                context.writeValue(
                    [],
                    'No optional official extensions are installed. Run "devshell extension catalog" to install one.\n',
                );
                return true;
            }
            const outcomes: ExtensionInstallOutcome[] = [];
            for (const entry of officialInstalled) {
                outcomes.push(
                    await performExtensionInstall(
                        {
                            instance: command.instance,
                            noRuntime: command.noRuntime,
                            prepareRuntime: command.prepareRuntime,
                            source: entry.id,
                            version: command.version,
                        },
                        context,
                        options,
                    ),
                );
            }
            const jsonPayload = outcomes.map((outcome) =>
                outcome.runtimeInstall === undefined
                    ? outcome.record
                    : {
                          ...outcome.record,
                          runtimeInstall: outcome.runtimeInstall,
                      },
            );
            const text = outcomes
                .map((outcome) =>
                    renderExtensionInstallOutcome(outcome, "Updated").trimEnd(),
                )
                .join("\n");
            context.writeValue(jsonPayload, `${text}\n`);
            return true;
        }
        case "extension.remove": {
            if (
                command.purge &&
                command.yes !== true &&
                context.outputFormat === "text" &&
                isInteractiveTty(context.stdin, context.stderr)
            ) {
                context.stderr.write(
                    `Purge all stored data, databases, and extension:${command.extensionId} secrets for "${command.extensionId}"? [y/N] `,
                );
                const answer = (await readCommandLine(context.stdin))
                    .trim()
                    .toLowerCase();
                if (answer !== "y" && answer !== "yes") {
                    context.stdout.write("Cancelled.\n");
                    return true;
                }
            }
            const result = await context.clients.extension.remove(
                command.extensionId,
                command.purge,
            );
            context.writeValue(result, renderExtensionRemoveResult(result));
            return true;
        }
        case "extension.inspect": {
            const record = await context.clients.extension.get(
                command.extensionId,
            );
            context.writeValue(record, renderExtensionInspect(record));
            return true;
        }
        case "extension.enable": {
            const record = await context.clients.extension.enable(
                command.extensionId,
            );
            context.writeValue(
                record,
                renderExtensionLifecycleAction("enabled", record),
            );
            return true;
        }
        case "extension.disable": {
            const record = await context.clients.extension.disable(
                command.extensionId,
                command.cascade ? { cascade: true } : undefined,
            );
            context.writeValue(
                record,
                renderExtensionLifecycleAction("disabled", record),
            );
            return true;
        }
        case "extension.reload": {
            const record = await context.clients.extension.reload(
                command.extensionId,
            );
            context.writeValue(
                record,
                renderExtensionLifecycleAction("reloaded", record),
            );
            return true;
        }
        case "cli.command": {
            if (command.commandId === "browser") {
                const prepareArgs = parseBrowserRuntimePrepareCommand(
                    command.args,
                );
                if (prepareArgs !== undefined) {
                    const result = await executeBrowserRuntimePrepare(
                        prepareArgs.instance,
                        context,
                        options,
                    );
                    const targetLabel = prepareArgs.instance
                        ? ` on instance "${prepareArgs.instance}"`
                        : " on default instance";
                    context.writeValue(
                        result,
                        `Prepared and installed Browser runtime (Playwright CLI ${result.playwrightCliVersion})${targetLabel}.\n`,
                    );
                    return true;
                }
            }
            const label = ["devshell", command.commandId, ...command.args]
                .slice(0, 5)
                .join(" ");
            const result = await withTtySpinner(
                context.stderr,
                `Running ${label}`,
                async (pauseSpinner) => {
                    const wrapRelay = (target: CliTextSink): CliTextSink => ({
                        write(chunk: string) {
                            pauseSpinner();
                            target.write(chunk);
                        },
                    });
                    const envDefaultInstance =
                        process.env.DEVSHELL_INSTANCE?.trim();
                    return await context.clients.cli.command(
                        command.commandId,
                        command.args,
                        {
                            ...(envDefaultInstance
                                ? { defaultInstance: envDefaultInstance }
                                : {}),
                            relay: {
                                input: context.stdin,
                                stderr: wrapRelay(context.stderr),
                                stdout: wrapRelay(
                                    context.outputFormat === "text"
                                        ? context.stdout
                                        : context.stderr,
                                ),
                            },
                            workingDirectory: process.cwd(),
                        },
                    );
                },
            );
            if (result.kind === "text") {
                const text = result.text ?? "";
                context.writeValue(
                    text,
                    text.endsWith("\n") ? text : `${text}\n`,
                );
            } else if (
                context.outputFormat === "text" &&
                result.text !== undefined
            ) {
                context.stdout.write(
                    result.text.endsWith("\n")
                        ? result.text
                        : `${result.text}\n`,
                );
            } else context.writeJson(result.value ?? null);
            return true;
        }
        default:
            return false;
    }
}

async function performExtensionInstall(
    input: {
        readonly instance?: string;
        readonly noRuntime?: boolean;
        readonly prepareRuntime?: boolean;
        readonly source: string;
        readonly version?: string;
    },
    context: CliDispatchContext,
    options: ExecuteExtensionCommandOptions,
): Promise<ExtensionInstallOutcome> {
    const localCandidate = resolve(input.source);
    const existsLocally = await pathExists(localCandidate);
    const catalogEntry =
        !existsLocally && !looksLikeFilesystemPath(input.source)
            ? findOfficialExtension(input.source)
            : undefined;

    if (!existsLocally && catalogEntry === undefined) {
        if (!looksLikeFilesystemPath(input.source)) {
            const names = OFFICIAL_EXTENSION_CATALOG.map((entry) => entry.id).join(
                ", ",
            );
            throw CliRenderError.usage(
                `Unknown official extension "${input.source}" and no local path exists at ${localCandidate}. Official extensions: ${names}. Run "devshell extension catalog" for details.`,
            );
        }
    }

    if (catalogEntry !== undefined) {
        const version =
            input.version ??
            (typeof context.version === "function"
                ? context.version()
                : undefined);
        const releaseOptions = releaseUrlOptionsFromEnv(version);
        const downloaded = await withTtySpinner(
            context.stderr,
            `Downloading official extension "${catalogEntry.id}" (${releaseOptions.version ?? "latest"})`,
            async () =>
                await downloadOfficialExtensionArtifacts(catalogEntry, {
                    ...releaseOptions,
                    fetchImpl: options.fetchImpl,
                    noRuntime: input.noRuntime,
                }),
        );
        try {
            const record = await withTtySpinner(
                context.stderr,
                `Installing extension "${catalogEntry.id}"`,
                async () =>
                    await context.clients.extension.install(
                        downloaded.bundlePath,
                    ),
            );
            if (
                downloaded.runtimePath !== undefined &&
                input.noRuntime !== true &&
                record.enabled
            ) {
                const runtimeInstall = await installRuntimeIntoControl(
                    record.id,
                    downloaded.runtimePath,
                    input.instance,
                    context,
                );
                return { record, runtimeInstall };
            }
            if (
                catalogEntry.runtime.kind === "on-demand" &&
                input.noRuntime !== true &&
                record.enabled
            ) {
                if (
                    input.prepareRuntime === true &&
                    catalogEntry.id === "browser"
                ) {
                    try {
                        const prepared = await executeBrowserRuntimePrepare(
                            input.instance,
                            context,
                            options,
                            record,
                        );
                        return {
                            record,
                            runtimeInstall: {
                                ...(input.instance === undefined
                                    ? {}
                                    : { instance: input.instance }),
                                result: prepared.result,
                                status: "installed",
                            },
                        };
                    } catch (error) {
                        return {
                            record,
                            runtimeInstall: {
                                hint: catalogEntry.runtime.prepareCommand,
                                reason:
                                    error instanceof Error
                                        ? error.message
                                        : String(error),
                                status: "skipped",
                            },
                        };
                    }
                }
                return {
                    record,
                    runtimeInstall: {
                        hint: `Run "${catalogEntry.runtime.prepareCommand}" to download Playwright + Chromium on demand.`,
                        status: "on-demand",
                    },
                };
            }
            if (downloaded.runtimeWarning !== undefined) {
                return {
                    record,
                    runtimeInstall: {
                        hint: `Run "devshell ${record.id} runtime install ${input.instance ?? "<instance>"} <runtime-dir-or-tar.gz>" to install the runtime manually.`,
                        reason: downloaded.runtimeWarning,
                        status: "skipped",
                    },
                };
            }
            return { record };
        } finally {
            await downloaded.cleanup();
        }
    }

    const resolvedSource = await resolveExtensionInstallSource(input.source);
    const record = await withTtySpinner(
        context.stderr,
        `Installing extension from ${input.source}`,
        async () =>
            await context.clients.extension.install(
                resolvedSource.extensionSource,
            ),
    );
    if (
        resolvedSource.runtimeDirectory !== undefined &&
        input.noRuntime !== true &&
        record.enabled
    ) {
        const runtimeInstall = await installRuntimeIntoControl(
            record.id,
            resolvedSource.runtimeDirectory,
            input.instance,
            context,
        );
        return { record, runtimeInstall };
    }
    return { record };
}

async function installRuntimeIntoControl(
    extensionIdValue: string,
    runtimeSource: string,
    targetInstance: string | undefined,
    context: CliDispatchContext,
): Promise<NonNullable<ExtensionInstallOutcome["runtimeInstall"]>> {
    const envDefaultInstance = process.env.DEVSHELL_INSTANCE?.trim();
    const runtimeArgv =
        targetInstance !== undefined
            ? ["runtime", "install", targetInstance, runtimeSource]
            : ["runtime", "install", runtimeSource];
    try {
        const runtimeResult = await withTtySpinner(
            context.stderr,
            `Installing ${extensionIdValue} runtime`,
            async () =>
                await context.clients.cli.command(
                    extensionIdValue,
                    runtimeArgv,
                    {
                        ...(targetInstance === undefined && envDefaultInstance
                            ? { defaultInstance: envDefaultInstance }
                            : {}),
                        workingDirectory: process.cwd(),
                    },
                ),
        );
        return {
            directory: runtimeSource,
            ...(targetInstance === undefined ? {} : { instance: targetInstance }),
            result:
                runtimeResult.kind === "json"
                    ? (runtimeResult.value ?? null)
                    : (runtimeResult.text ?? ""),
            status: "installed",
        };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        return {
            directory: runtimeSource,
            hint: `Run "devshell ${extensionIdValue} runtime install ${targetInstance ?? "<instance>"} ${runtimeSource}" once the target instance is ready.`,
            reason,
            status: "skipped",
        };
    }
}

export function parseBrowserRuntimePrepareCommand(
    args: readonly string[],
): { readonly instance?: string } | undefined {
    const positionals: string[] = [];
    let instance: string | undefined;
    for (let index = 0; index < args.length; index += 1) {
        const token = args[index]!;
        if (token === "--") {
            positionals.push(...args.slice(index + 1));
            break;
        }
        if (token === "--instance" || token === "-i") {
            const value = args[index + 1]?.trim();
            if (!value || value.startsWith("-")) {
                throw CliRenderError.usage(
                    "Specify a non-empty value for --instance.",
                );
            }
            instance = value;
            index += 1;
            continue;
        }
        if (token.startsWith("--instance=")) {
            const value = token.slice("--instance=".length).trim();
            if (!value) {
                throw CliRenderError.usage(
                    "Specify a non-empty value for --instance.",
                );
            }
            instance = value;
            continue;
        }
        if (token.startsWith("-")) {
            return undefined;
        }
        positionals.push(token);
    }
    if (
        positionals.length === 2 &&
        positionals[0] === "runtime" &&
        positionals[1] === "prepare"
    ) {
        return instance === undefined ? {} : { instance };
    }
    if (
        positionals.length === 3 &&
        positionals[0] === "runtime" &&
        positionals[1] === "prepare"
    ) {
        return { instance: instance ?? positionals[2] };
    }
    return undefined;
}

async function executeBrowserRuntimePrepare(
    targetInstance: string | undefined,
    context: CliDispatchContext,
    options: ExecuteExtensionCommandOptions,
    existingRecord?: ExtensionRuntimeRecord,
): Promise<{
    readonly instance?: string;
    readonly playwrightCliVersion: string;
    readonly result: unknown;
}> {
    const record =
        existingRecord ?? (await context.clients.extension.get("browser"));
    if (!record.selectedGeneration) {
        throw CliRenderError.usage(
            'Browser extension is not installed. Run "devshell extension install browser" first.',
        );
    }
    const extensionCodeDirectory = resolveInstalledExtensionCodeDirectory(
        "browser",
        record.selectedGeneration,
        { homeDirectory: context.homeDirectory },
    );
    const prepare = options.prepareBrowserRuntime ?? prepareBrowserRuntimeStage;
    const staged = await withTtySpinner(
        context.stderr,
        "Preparing Browser runtime (downloading @playwright/cli and Chromium headless shell)",
        async () => await prepare({ extensionCodeDirectory }),
    );
    try {
        const envDefaultInstance = process.env.DEVSHELL_INSTANCE?.trim();
        const runtimeArgv =
            targetInstance !== undefined
                ? ["runtime", "install", targetInstance, staged.runtimeDirectory]
                : ["runtime", "install", staged.runtimeDirectory];
        const runtimeResult = await withTtySpinner(
            context.stderr,
            "Installing Browser runtime into Control",
            async () =>
                await context.clients.cli.command("browser", runtimeArgv, {
                    ...(targetInstance === undefined && envDefaultInstance
                        ? { defaultInstance: envDefaultInstance }
                        : {}),
                    workingDirectory: process.cwd(),
                }),
        );
        return {
            ...(targetInstance === undefined ? {} : { instance: targetInstance }),
            playwrightCliVersion: staged.playwrightCliVersion,
            result:
                runtimeResult.kind === "json"
                    ? (runtimeResult.value ?? null)
                    : (runtimeResult.text ?? ""),
        };
    } finally {
        await staged.cleanup();
    }
}

function looksLikeFilesystemPath(value: string): boolean {
    return (
        value.includes("/") ||
        value.includes("\\") ||
        value.startsWith(".") ||
        value.endsWith(".dsext")
    );
}

function isInteractiveTty(
    stdin: NodeJS.ReadableStream,
    stderr: CliTextSink,
): boolean {
    const stdinTty =
        "isTTY" in stdin && (stdin as { isTTY?: boolean }).isTTY === true;
    return stdinTty && stderr.isTTY === true;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_DELAY_MS = 250;
const SPINNER_INTERVAL_MS = 80;

interface CliTextSink {
    isTTY?: boolean;
    write(chunk: string): void;
}

async function withTtySpinner<T>(
    stderr: CliTextSink,
    label: string,
    action: (pauseSpinner: () => void) => Promise<T>,
): Promise<T> {
    if (stderr.isTTY !== true) {
        return await action(() => undefined);
    }
    let frame = 0;
    let active = false;
    let paused = false;
    const startedAt = Date.now();
    let interval: NodeJS.Timeout | undefined;

    const clear = () => {
        if (!active) return;
        stderr.write("\r\x1b[2K");
        active = false;
    };

    const render = () => {
        if (paused) return;
        const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
        const suffix = elapsedSec > 0 ? ` (${elapsedSec}s)` : "";
        const glyph = SPINNER_FRAMES[frame % SPINNER_FRAMES.length]!;
        frame += 1;
        stderr.write(`\r\x1b[2K${glyph} ${label}...${suffix}`);
        active = true;
    };

    const delay = setTimeout(() => {
        if (paused) return;
        render();
        interval = setInterval(render, SPINNER_INTERVAL_MS);
        interval.unref();
    }, SPINNER_DELAY_MS);
    delay.unref();

    const pauseSpinner = () => {
        paused = true;
        clearTimeout(delay);
        if (interval !== undefined) {
            clearInterval(interval);
            interval = undefined;
        }
        clear();
    };

    try {
        return await action(pauseSpinner);
    } finally {
        pauseSpinner();
    }
}

function cliCommandId(value: string | undefined): string {
    const id = required(value, "CLI command id is required");
    if (/^[a-z][a-z0-9-]*$/u.test(id)) return id;
    throw CliRenderError.usage("CLI command id must match [a-z][a-z0-9-]*");
}

function extensionId(value: string | undefined): string {
    const id = required(value, "extension id is required");
    if (/^[a-z][a-z0-9-]*$/u.test(id)) return id;
    throw CliRenderError.usage("extension id must match [a-z][a-z0-9-]*");
}

function required(value: string | undefined, message: string): string {
    if (value) return value;
    throw CliRenderError.usage(message);
}

function expectNoExtra<T extends CliParsedCommand>(
    argv: readonly string[],
    value: T,
): T {
    if (argv.length !== 1)
        throw CliRenderError.usage(`Unexpected arguments for ${argv[0]}`);
    return value;
}

async function pathExists(target: string): Promise<boolean> {
    try {
        await access(target);
        return true;
    } catch {
        return false;
    }
}

export async function resolveExtensionInstallSource(
    rawSource: string,
): Promise<{ extensionSource: string; runtimeDirectory?: string }> {
    const resolved = resolve(rawSource);
    const nestedExtension = join(resolved, "extension");
    const nestedRuntime = join(resolved, "runtime");
    if (await pathExists(join(nestedExtension, "devshell-extension.json"))) {
        const hasRuntime = await pathExists(join(nestedRuntime, "runtime.json"));
        return {
            extensionSource: nestedExtension,
            ...(hasRuntime ? { runtimeDirectory: nestedRuntime } : {}),
        };
    }
    if (await pathExists(join(resolved, "devshell-extension.json"))) {
        const siblingRuntime = join(dirname(resolved), "runtime");
        const hasSiblingRuntime = await pathExists(
            join(siblingRuntime, "runtime.json"),
        );
        return {
            extensionSource: resolved,
            ...(hasSiblingRuntime ? { runtimeDirectory: siblingRuntime } : {}),
        };
    }
    return { extensionSource: resolved };
}
